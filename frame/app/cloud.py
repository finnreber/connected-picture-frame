"""Keeps a copy of every picture on the Pi and listens for new ones."""

import asyncio
import json
import logging
import os
import random
from pathlib import Path

import aiohttp

log = logging.getLogger("lovebox.cloud")

PING = 25
QUIET = 70  # no reply for this long means the connection is dead
RESYNC = 900


def write(path: Path, data: bytes):
    """Replace a file in one step, so pulling the plug can't leave half of it."""
    tmp = path.with_suffix(path.suffix + ".tmp")
    with open(tmp, "wb") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def load(path: Path, default):
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return default


class Cloud:
    def __init__(self, url, token, data: Path, on_change):
        self.url = url.rstrip("/")
        self.headers = {"Authorization": f"Bearer {token}"}
        self.dir = data / "pictures"
        self.dir.mkdir(parents=True, exist_ok=True)
        self.index = data / "index.json"
        self.on_change = on_change
        self.online = False
        self.ws = None
        self.sync_lock = asyncio.Lock()
        self.unsent = None  # last picture shown while offline
        # Deleted on this screen. Kept until the website knows, so it works offline.
        self.removed_file = data / "removed.json"
        self.removed = set(load(self.removed_file, []))
        self.resync = asyncio.Event()
        self.pictures = [p for p in load(self.index, []) if self.has(p["id"]) and p["id"] not in self.removed]

    def file(self, pid, which):
        return self.dir / f"{int(pid)}.{which}"

    def has(self, pid):
        return self.file(pid, "image").exists() and self.file(pid, "thumb").exists()

    async def get(self, http, path):
        async with http.get(self.url + path, headers=self.headers) as res:
            if res.status == 404:
                return None
            res.raise_for_status()
            return await res.read()

    async def sync(self, http):
        async with self.sync_lock:
            await self.send_removed(http)
            listed = json.loads(await self.get(http, "/api/pictures"))["pictures"]
            keep = {p["id"] for p in listed}
            # Newest first, so a new picture shows before older ones fill in.
            for i, p in enumerate(listed):
                if self.has(p["id"]):
                    continue
                for which in ("image", "thumb"):
                    body = await self.get(http, f"/api/pictures/{p['id']}/{which}")
                    if body:
                        await asyncio.to_thread(write, self.file(p["id"], which), body)
                if i == 0:
                    self.publish(listed)
            self.publish(listed)
            for f in self.dir.iterdir():
                if not f.stem.isdigit() or int(f.stem) not in keep:
                    f.unlink(missing_ok=True)

    async def send_removed(self, http):
        for pid in list(self.removed):
            async with http.delete(f"{self.url}/api/pictures/{pid}", headers=self.headers) as res:
                if res.status in (200, 404):
                    self.removed.discard(pid)
                    self.save_removed()
                else:
                    log.warning("The website didn't accept a deletion (%s). Update the website.", res.status)

    def save_removed(self):
        write(self.removed_file, json.dumps(sorted(self.removed)).encode())

    def remove(self, ids):
        self.removed |= {p["id"] for p in self.pictures} & set(ids)
        self.save_removed()
        self.publish(self.pictures)
        self.resync.set()

    def publish(self, listed):
        ready = [
            {k: p[k] for k in ("id", "kind", "caption", "createdAt", "sentAt")} for p in listed
            if self.has(p["id"]) and p["id"] not in self.removed
        ]
        if ready != self.pictures:
            self.pictures = ready
            write(self.index, json.dumps(ready).encode())
            self.on_change()

    async def shown(self, pid, sent_at):
        self.unsent = {"type": "shown", "id": pid, "sentAt": sent_at}
        await self.flush()

    async def flush(self):
        if self.unsent and self.ws and not self.ws.closed:
            message, self.unsent = self.unsent, None
            try:
                await self.ws.send_json(message)
            except (ConnectionError, RuntimeError):
                self.unsent = message

    def set_online(self, value):
        if value != self.online:
            self.online = value
            log.info("Connected" if value else "Disconnected")
            self.on_change()

    async def run(self):
        wait = 1
        timeout = aiohttp.ClientTimeout(total=60, sock_connect=15)
        async with aiohttp.ClientSession(timeout=timeout) as http:
            while True:
                try:
                    await self.session(http)
                    wait = 1
                except aiohttp.WSServerHandshakeError as err:
                    if err.status == 401:
                        log.error("The website refused this frame's key. Run setup again and copy config.json here.")
                        wait = 60
                except (aiohttp.ClientError, asyncio.TimeoutError, OSError, ValueError) as err:
                    log.info("Can't reach the website: %s", type(err).__name__)
                except Exception:
                    log.exception("Sync failed")
                if self.online:
                    wait = 1
                self.set_online(False)
                await asyncio.sleep(wait + random.random())
                wait = min(wait * 2, 30)

    async def session(self, http):
        async with http.ws_connect(self.url + "/api/live", headers=self.headers) as ws:
            self.ws = ws
            changed = self.resync
            changed.set()  # catch up on anything sent while offline

            async def syncing():
                while True:
                    try:
                        await asyncio.wait_for(changed.wait(), RESYNC)
                    except asyncio.TimeoutError:
                        pass
                    changed.clear()
                    await self.sync(http)

            async def pinging():
                while True:
                    await ws.send_str("ping")
                    await asyncio.sleep(PING)

            async def listening():
                while True:
                    msg = await ws.receive(timeout=QUIET)
                    if msg.type != aiohttp.WSMsgType.TEXT:
                        return
                    if msg.data == "pong":
                        self.set_online(True)
                    elif json.loads(msg.data).get("type") == "changed":
                        changed.set()

            tasks = [asyncio.create_task(t()) for t in (syncing, pinging, listening)]
            try:
                await self.flush()
                done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                for t in done:
                    t.result()
            finally:
                self.ws = None
                for t in tasks:
                    t.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
