"""The frame. Serves the screen on this Pi and the phone page during Wi-Fi setup."""

import asyncio
import json
import logging
import os
import time
from pathlib import Path

import qrcode
from aiohttp import web

from cloud import Cloud, load, write
from wifi import SETUP_IP, Wifi, WifiError

log = logging.getLogger("lovebox")
UI = Path(__file__).parent / "ui"
CONFIG = Path(os.environ.get("LOVEBOX_CONFIG", "/etc/lovebox/config.json"))
DATA = Path(os.environ.get("LOVEBOX_DATA", "/var/lib/lovebox"))
RUN = Path(os.environ.get("LOVEBOX_RUN", "/run/lovebox"))
SCREEN_PORT = int(os.environ.get("LOVEBOX_PORT", "8080"))
PHONE_PORT = int(os.environ.get("LOVEBOX_PHONE_PORT", "80"))
NO_STORE = {"Cache-Control": "no-store"}


def qr_svg(text):
    code = qrcode.QRCode(border=3, error_correction=qrcode.constants.ERROR_CORRECT_M)
    code.add_data(text)
    grid = code.get_matrix()
    n = len(grid)
    path = "".join(f"M{x} {y}h1v1h-1z" for y, row in enumerate(grid) for x, on in enumerate(row) if on)
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {n} {n}" shape-rendering="crispEdges">'
        f'<path fill="#fff" d="M0 0h{n}v{n}H0z"/><path d="{path}"/></svg>'
    )


class Frame:
    def __init__(self):
        config = json.loads(CONFIG.read_text())
        self.settings_file = DATA / "settings.json"
        self.settings = load(self.settings_file, {})
        self.listeners = set()
        self.tasks = set()
        self.wifi = Wifi(self.changed, self.settings.get("setupPassword"))
        self.save(setupPassword=self.wifi.password)
        self.cloud = Cloud(config["url"], config["token"], DATA, self.changed)

    def save(self, **values):
        new = {**self.settings, **values}
        if new != self.settings:
            self.settings = new
            write(self.settings_file, json.dumps(new).encode())

    def state(self):
        pictures = self.cloud.pictures
        pinned = self.settings.get("pinned")
        if not any(p["id"] == pinned for p in pictures):
            pinned = None
        return {"online": self.cloud.online, "wifi": self.wifi.public(), "pictures": pictures, "pinned": pinned,
                "slideshow": bool(self.settings.get("slideshow"))}

    def changed(self):
        for queue in self.listeners:
            if queue.empty():
                queue.put_nowait(True)

    def background(self, coro):
        async def guarded():
            try:
                await coro
            except WifiError:
                pass  # already on screen
            except Exception:
                log.exception("Background task failed")

        task = asyncio.create_task(guarded())
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)

    # ---- the screen (only reachable from the Pi itself) ----

    async def events(self, request):
        res = web.StreamResponse(headers={"Content-Type": "text/event-stream", **NO_STORE})
        await res.prepare(request)
        queue = asyncio.Queue()
        self.listeners.add(queue)
        try:
            while True:
                await res.write(f"data: {json.dumps(self.state())}\n\n".encode())
                try:
                    await asyncio.wait_for(queue.get(), 20)
                except asyncio.TimeoutError:
                    pass
        except (ConnectionError, asyncio.CancelledError):
            pass
        finally:
            self.listeners.discard(queue)
        return res

    async def media(self, request):
        path = self.cloud.file(request.match_info["id"], request.match_info["which"])
        if not path.exists():
            raise web.HTTPNotFound()
        data = path.read_bytes()
        kind = "image/png" if data[:4] == b"\x89PNG" else "image/webp" if data[:4] == b"RIFF" else "image/jpeg"
        return web.Response(body=data, content_type=kind, headers={"Cache-Control": "max-age=31536000, immutable"})

    async def shown(self, request):
        body = await request.json()
        await self.cloud.shown(int(body["id"]), int(body["sentAt"]))
        return web.json_response({})

    async def show(self, request):
        """Choose what stays on screen: the slideshow, one kept picture, or the newest."""
        body = await request.json()
        self.save(slideshow=body.get("slideshow") is True, pinned=body.get("pinned"))
        self.changed()
        return web.json_response({})

    async def delete(self, request):
        self.cloud.remove([int(i) for i in (await request.json())["ids"]])
        return web.json_response({})

    async def qr(self, request):
        text = {
            "wifi": f"WIFI:T:WPA;S:Lovebox-Setup;P:{self.wifi.password};;",
            "page": f"http://{SETUP_IP}",
        }.get(request.match_info["what"])
        if not text:
            raise web.HTTPNotFound()
        return web.Response(text=qr_svg(text), content_type="image/svg+xml", headers=NO_STORE)

    async def networks(self, request):
        async with self.wifi.lock:
            return web.json_response({"networks": await self.wifi.scan()})

    async def join(self, request):
        ssid, password, hidden = await self.read_join(request)
        self.background(self.wifi.connect(ssid, password, hidden))
        return web.json_response({})

    async def read_join(self, request):
        body = await request.json()
        ssid, password = str(body.get("ssid", "")), str(body.get("password", ""))
        if not 1 <= len(ssid.encode()) <= 32:
            raise web.HTTPBadRequest(text="Choose a network first.")
        if password and not 8 <= len(password) <= 63:
            raise web.HTTPBadRequest(text="Wi-Fi passwords have at least 8 characters.")
        if self.wifi.lock.locked():
            raise web.HTTPConflict(text="The frame is already changing networks. Wait a moment.")
        return ssid, password, bool(body.get("hidden"))

    async def forget(self, request):
        await self.wifi.forget(str((await request.json())["ssid"]))
        return web.json_response({})

    async def setup(self, request):
        on = (await request.json())["on"]
        self.background(self.wifi.start_setup(manual=True) if on else self.wifi.stop_setup())
        return web.json_response({})

    async def power(self, request):
        action = (await request.json())["action"]
        if action == "desktop":
            (RUN / "desktop").touch()
        elif action in ("poweroff", "reboot"):
            await asyncio.create_subprocess_exec("systemctl", action)
        else:
            raise web.HTTPBadRequest()
        return web.json_response({})

    @web.middleware
    async def local_only(self, request, handler):
        # Stops other web pages or devices from posing as the screen.
        if request.host.split(":")[0] not in ("localhost", "127.0.0.1"):
            raise web.HTTPForbidden()
        origin = request.headers.get("Origin")
        if origin and origin != f"http://{request.host}":
            raise web.HTTPForbidden()
        response = await handler(request)
        if not response.prepared:
            response.headers.setdefault("Cache-Control", "no-cache")  # so updates show up right away
        return response

    def screen_app(self):
        app = web.Application(middlewares=[self.local_only])
        app.add_routes([
            web.get("/", lambda r: web.FileResponse(UI / "index.html", headers=NO_STORE)),
            web.get("/events", self.events),
            web.get(r"/media/{id:\d+}/{which:image|thumb}", self.media),
            web.get("/qr/{what}", self.qr),
            web.post("/shown", self.shown),
            web.post("/show", self.show),
            web.post("/delete", self.delete),
            web.get("/wifi/networks", self.networks),
            web.post("/wifi/join", self.join),
            web.post("/wifi/forget", self.forget),
            web.post("/wifi/setup", self.setup),
            web.post("/power", self.power),
            web.static("/ui", UI),
        ])
        return app

    # ---- the phone page (only answers while the setup network is on) ----

    @web.middleware
    async def setup_only(self, request, handler):
        here = request.transport.get_extra_info("sockname") if request.transport else None
        test = os.environ.get("LOVEBOX_TEST_PHONE")
        if not self.wifi.setup or not here or (here[0] != SETUP_IP and not test):
            raise web.HTTPNotFound()
        self.wifi.last_portal_use = time.monotonic()
        # Phones check for internet by loading a page of their own. Sending that
        # check here is what makes the setup page pop up by itself.
        if request.method == "GET" and not test and request.host.split(":")[0] != SETUP_IP:
            raise web.HTTPFound(f"http://{SETUP_IP}/")
        return await handler(request)

    async def phone_state(self, request):
        return web.json_response({"networks": self.wifi.networks, "error": self.wifi.error}, headers=NO_STORE)

    async def phone_join(self, request):
        ssid, password, hidden = await self.read_join(request)

        async def later():
            await asyncio.sleep(1.5)  # let the phone receive the answer first
            await self.wifi.connect(ssid, password, hidden)

        self.background(later())
        return web.json_response({})

    def phone_app(self):
        app = web.Application(middlewares=[self.setup_only])
        page = lambda r: web.FileResponse(UI / "phone.html", headers=NO_STORE)
        app.add_routes([
            web.get("/state", self.phone_state),
            web.post("/join", self.phone_join),
            web.get("/shantell.woff2", lambda r: web.FileResponse(UI / "shantell.woff2")),
            web.get("/{any:.*}", page),
        ])
        return app

    async def main(self):
        for app, host, port in (
            (self.screen_app(), "127.0.0.1", SCREEN_PORT),
            (self.phone_app(), "0.0.0.0", PHONE_PORT),
        ):
            runner = web.AppRunner(app, access_log=None)
            await runner.setup()
            await web.TCPSite(runner, host, port).start()
        await asyncio.gather(self.cloud.run(), self.wifi.watch())


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    asyncio.run(Frame().main())
