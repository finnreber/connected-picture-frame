"""Wi-Fi control through NetworkManager (nmcli), plus the setup network.

The Pi has one radio, so it can't be on her Wi-Fi and run the setup network at
the same time. Every change goes through one lock to keep them from colliding.
"""

import asyncio
import contextlib
import logging
import os
import re
import secrets
import time

log = logging.getLogger("lovebox.wifi")

DEV = os.environ.get("LOVEBOX_WIFI", "wlan0")
SETUP = "lovebox-setup"
SETUP_SSID = "Lovebox-Setup"
SETUP_IP = "10.42.0.1"

OFFLINE_GRACE = int(os.environ.get("LOVEBOX_GRACE", "45"))  # seconds without a network before the setup screen opens
RETRY_SAVED = 180  # while waiting in setup, try known networks this often
IDLE = 180  # someone using the setup page within this time isn't interrupted


class WifiError(Exception):
    """A problem worth showing on the screen."""


def split(line):
    """Split one line of `nmcli -t` output, where ':' inside values is escaped."""
    fields, chars = [""], iter(line)
    for ch in chars:
        if ch == "\\":
            fields[-1] += next(chars, "")
        elif ch == ":":
            fields.append("")
        else:
            fields[-1] += ch
    return fields


async def run(*args, timeout=30):
    proc = await asyncio.create_subprocess_exec(
        *args,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        env={**os.environ, "LC_ALL": "C.UTF-8"},
    )
    try:
        out, err = await asyncio.wait_for(proc.communicate(), timeout)
    except asyncio.TimeoutError:
        with contextlib.suppress(ProcessLookupError):
            proc.kill()
        await proc.wait()
        return 124, "", "timed out"
    return proc.returncode, out.decode(errors="replace"), err.decode(errors="replace")


def explain(text, ssid):
    low = text.lower()
    if "secrets were required" in low or "psk" in low or "802-11-wireless-security" in low:
        return f"That password didn't work for {ssid}. Check it and try again."
    if "no network with ssid" in low or "not found" in low:
        return f"{ssid} is out of range. Move the frame closer, then try again."
    return f"The frame couldn't join {ssid}. Check the password and try again."


class Wifi:
    def __init__(self, on_change, password=None):
        self.on_change = on_change
        # Easy to type: no letters or digits that look alike.
        self.password = password or "".join(secrets.choice("abcdefghjkmnpqrstuvwxyz23456789") for _ in range(10))
        self.lock = asyncio.Lock()
        self.networks = []
        self.ssid = None
        self.wired = False
        self.setup = False
        self.manual = False
        self.joining = None
        self.error = None
        self.last_portal_use = 0.0
        self.setup_since = 0.0
        self.offline_since = None
        self.was_connected = False  # since the frame was plugged in

    def public(self):
        return {
            "connected": bool(self.ssid or self.wired),
            "ssid": self.ssid,
            "wired": self.wired,
            "wasConnected": self.was_connected,
            "joining": self.joining,
            "error": self.error,
            "manual": self.manual,
            "setup": {"ssid": SETUP_SSID, "password": self.password, "url": f"http://{SETUP_IP}"} if self.setup else None,
        }

    # ---- reading ----

    async def refresh(self):
        before = self.public()
        code, out, _ = await run("nmcli", "-t", "-f", "DEVICE,TYPE,STATE,CONNECTION", "device")
        if code:
            return
        ssid, wired, setup = None, False, False
        for line in out.splitlines():
            dev, kind, state, name = (split(line) + [""] * 4)[:4]
            if not state.startswith("connected") or "externally" in state:
                continue
            if kind == "ethernet":
                wired = True
            elif dev == DEV and name == SETUP:
                setup = True
            elif dev == DEV:
                ssid = name
        if ssid:
            _, value, _ = await run("nmcli", "-g", "802-11-wireless.ssid", "connection", "show", ssid)
            ssid = re.sub(r"\\(.)", r"\1", value.strip()) or ssid
        self.ssid, self.wired, self.setup = ssid, wired, setup
        self.was_connected = self.was_connected or bool(ssid or wired)
        if self.public() != before:
            self.on_change()

    async def scan(self):
        """List networks in range, strongest first. Keeps the last list during setup."""
        if self.setup:
            return self.networks
        code, out, _ = await run(
            "nmcli", "-t", "-f", "SSID,SIGNAL,SECURITY", "device", "wifi", "list", "ifname", DEV, "--rescan", "yes"
        )
        if code:
            return self.networks
        saved = {s["ssid"] for s in await self.saved()}
        found = {}
        for line in out.splitlines():
            ssid, signal, security = (split(line) + [""] * 3)[:3]
            if not ssid or ssid == SETUP_SSID:
                continue
            strength = int(signal) if signal.isdigit() else 0
            if ssid not in found or strength > found[ssid]["signal"]:
                found[ssid] = {
                    "ssid": ssid,
                    "signal": strength,
                    "locked": security not in ("", "--"),
                    "login": "802.1X" in security,
                    "saved": ssid in saved,
                }
        self.networks = sorted(found.values(), key=lambda n: -n["signal"])
        return self.networks

    async def saved(self):
        _, out, _ = await run("nmcli", "-t", "-f", "UUID,TYPE,NAME", "connection", "show")
        result = []
        for line in out.splitlines():
            uuid, kind, name = (split(line) + [""] * 3)[:3]
            if "wireless" not in kind or name == SETUP:
                continue
            _, ssid, _ = await run("nmcli", "-g", "802-11-wireless.ssid", "connection", "show", uuid)
            result.append({"uuid": uuid, "ssid": re.sub(r"\\(.)", r"\1", ssid.strip()) or name})
        return result

    # ---- changing ----

    async def connect(self, ssid, password="", hidden=False):
        """Join a network. On failure, go back to how things were."""
        async with self.lock:
            was_setup, previous = self.setup, self.ssid
            self.joining, self.error = ssid, None
            self.on_change()
            try:
                await self._join(ssid, password, hidden)
                self.manual = False
            except WifiError as err:
                self.error = str(err)
                if previous and not was_setup:
                    await self._up(previous)
                elif was_setup:
                    await self._start_setup(scan=False)
                raise
            finally:
                self.joining = None
                self.offline_since = None
                await self.refresh()
                self.on_change()

    async def _join(self, ssid, password, hidden):
        if self.setup:
            await run("nmcli", "connection", "down", SETUP)
            self.setup = False
        # The radio needs a moment to look around after running the setup network.
        seen = None
        for attempt in range(6):
            seen = next((n for n in await self.scan() if n["ssid"] == ssid), None)
            if seen or hidden:
                break
            await asyncio.sleep(3)
        if not seen and not hidden:
            raise WifiError(explain("not found", ssid))
        if seen and seen["login"]:
            raise WifiError(f"{ssid} needs a username as well as a password, which the frame can't use. Try another network.")

        before = await self.saved()
        known = [s["uuid"] for s in before if s["ssid"] == ssid]
        if known and not password:
            code, out, err = await run("nmcli", "-w", "40", "connection", "up", known[0], timeout=50)
        else:
            args = ["nmcli", "-w", "40", "device", "wifi", "connect", ssid, "ifname", DEV]
            if password:
                args += ["password", password]
            if hidden:
                args += ["hidden", "yes"]
            code, out, err = await run(*args, timeout=50)
        # nmcli has reported some failures with a zero exit code.
        if code == 0 and "error" not in (out + err).lower():
            return
        log.warning("Joining a network failed (code %s)", code)
        had = {s["uuid"] for s in before}
        for s in await self.saved():
            if s["ssid"] == ssid and s["uuid"] not in had:
                await run("nmcli", "connection", "delete", s["uuid"])
        raise WifiError(explain(out + err, ssid))

    async def _up(self, ssid):
        for s in await self.saved():
            if s["ssid"] == ssid:
                code, _, _ = await run("nmcli", "-w", "30", "connection", "up", s["uuid"], timeout=40)
                if code == 0:
                    return True
        return False

    async def _join_any_saved(self):
        """Join the strongest network the frame already knows."""
        for n in await self.scan():
            if n["saved"] and await self._up(n["ssid"]):
                return True
        return False

    async def forget(self, ssid):
        async with self.lock:
            for s in await self.saved():
                if s["ssid"] == ssid:
                    await run("nmcli", "connection", "delete", s["uuid"])
            for n in self.networks:
                if n["ssid"] == ssid:
                    n["saved"] = False
            await self.refresh()

    async def start_setup(self, manual=False):
        async with self.lock:
            self.error = None
            self.manual = manual
            self.on_change()
            await self._start_setup()

    async def _start_setup(self, scan=True):
        if scan:
            await self.scan()
        _, out, _ = await run("nmcli", "-t", "-f", "NAME", "connection", "show")
        if SETUP not in out.splitlines():
            await run("nmcli", "connection", "add", "type", "wifi", "ifname", DEV, "con-name", SETUP,
                      "autoconnect", "no", "ssid", SETUP_SSID)
        await run(
            "nmcli", "connection", "modify", SETUP,
            "802-11-wireless.mode", "ap", "802-11-wireless.band", "bg", "802-11-wireless.channel", "6",
            "ipv4.method", "shared", "ipv4.addresses", f"{SETUP_IP}/24", "ipv6.method", "disabled",
            # Without these, phones often refuse a network made by a Pi.
            "wifi-sec.key-mgmt", "wpa-psk", "wifi-sec.proto", "rsn", "wifi-sec.pairwise", "ccmp",
            "wifi-sec.group", "ccmp", "wifi-sec.pmf", "disable", "wifi-sec.psk", self.password,
        )
        code, out, err = await run("nmcli", "-w", "30", "connection", "up", SETUP, timeout=40)
        if code:
            log.error("Setup network didn't start: %s", (out + err).strip())
            self.error = "The phone setup network didn't start. Choose a network on this screen instead."
        self.setup = code == 0
        self.setup_since = time.monotonic()
        self.on_change()

    async def stop_setup(self):
        async with self.lock:
            self.manual, self.error = False, None
            await run("nmcli", "connection", "down", SETUP)
            self.setup = False
            self.on_change()
            await self._join_any_saved()
            self.offline_since = None
            await self.refresh()

    async def _phones(self):
        _, out, _ = await run("/usr/sbin/iw", "dev", DEV, "station", "dump")
        return out.count("Station ")

    # ---- looking after itself ----

    async def step(self):
        if self.lock.locked():
            return
        await self.refresh()
        now = time.monotonic()
        if self.ssid or self.wired:
            self.offline_since = None
            return
        if self.setup:
            # Her router may just have been restarting, so keep trying it, but
            # never while someone is in the middle of using the setup page.
            busy = now - max(self.last_portal_use, self.setup_since) < (RETRY_SAVED if not self.manual else 600)
            if busy or now - self.last_portal_use < IDLE or await self._phones():
                return
            async with self.lock:
                await run("nmcli", "connection", "down", SETUP)
                self.setup = False
                if not await self._join_any_saved():
                    await self._start_setup(scan=False)
                await self.refresh()
            return
        self.offline_since = self.offline_since or now
        if now - self.offline_since < OFFLINE_GRACE:
            return
        async with self.lock:
            if await self._join_any_saved():
                await self.refresh()
            else:
                await self._start_setup(scan=False)

    async def watch(self):
        while True:
            try:
                await self.step()
            except Exception:
                log.exception("Wi-Fi check failed")
            await asyncio.sleep(4)
