"""Run with: python3 -m unittest discover tests   (from the frame folder)"""
import asyncio, json, os, sys, tempfile, unittest
from pathlib import Path

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE.parent / "app"))
import wifi as module
from wifi import SETUP, Wifi, WifiError, split

HOME, CAFE = "Apt: 4B\\5G", "Cafe"


class WifiTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        bin = Path(self.tmp.name)
        (bin / "nmcli").write_text(f'#!/bin/sh\nexec {sys.executable} {HERE}/fake_nmcli.py "$@"\n')
        (bin / "nmcli").chmod(0o755)
        self.file = bin / "air.json"
        os.environ["FAKE_WIFI"] = str(self.file)
        os.environ["PATH"] = f"{bin}:{os.environ['PATH']}"
        self.air(active=None, saved=[], hidden={"Secret": {"password": "hiddenpass", "signal": 50, "security": "WPA2"}}, log=[],
                 air={HOME: {"password": "correct horse", "signal": 80, "security": "WPA2"},
                      CAFE: {"signal": 40, "security": ""},
                      "Campus": {"signal": 60, "security": "WPA2 802.1X"}})
        self.wifi = Wifi(lambda: None)
        async def phones(): return 0
        self.wifi._phones = phones
        real = asyncio.sleep
        module.asyncio.sleep = lambda s: real(0)
        self.addCleanup(setattr, module.asyncio, "sleep", real)

    def air(self, **values):
        now = json.loads(self.file.read_text()) if self.file.exists() else {}
        self.file.write_text(json.dumps({**now, **values}))

    def now(self):
        return json.loads(self.file.read_text())

    def names(self):
        return {c["ssid"] for c in self.now()["saved"]} - {"Lovebox-Setup"}

    def test_split(self):
        self.assertEqual(split(r"a\:b:x\\:"), ["a:b", "x\\", ""])

    async def test_joins_from_the_setup_network(self):
        await self.wifi.start_setup()
        self.assertEqual(self.now()["active"], SETUP)
        self.assertEqual([n["ssid"] for n in self.wifi.networks], [HOME, "Campus", CAFE])
        await self.wifi.connect(HOME, "correct horse")
        self.assertEqual((self.wifi.ssid, self.wifi.setup, self.wifi.error), (HOME, False, None))

    async def test_wrong_password_returns_to_setup_and_saves_nothing(self):
        await self.wifi.start_setup()
        with self.assertRaises(WifiError):
            await self.wifi.connect(HOME, "wrong password")
        self.assertEqual(self.now()["active"], SETUP)
        self.assertIn("password didn't work", self.wifi.error)
        self.assertEqual(self.names(), set())

    async def test_wrong_password_keeps_the_current_network(self):
        await self.wifi.connect(CAFE)
        with self.assertRaises(WifiError):
            await self.wifi.connect(HOME, "wrong password")
        self.assertEqual(self.wifi.ssid, CAFE)

    async def test_saved_network_needs_no_password(self):
        await self.wifi.connect(HOME, "correct horse")
        await self.wifi.connect(CAFE)
        await self.wifi.connect(HOME)
        self.assertEqual(self.wifi.ssid, HOME)
        self.assertEqual(len(self.names()), 2)

    async def test_hidden_campus_and_missing_networks(self):
        await self.wifi.connect("Secret", "hiddenpass", hidden=True)
        self.assertEqual(self.wifi.ssid, "Secret")
        with self.assertRaisesRegex(WifiError, "username"):
            await self.wifi.connect("Campus", "whatever1")
        with self.assertRaisesRegex(WifiError, "out of range"):
            await self.wifi.connect("Gone", "whatever1")

    async def test_new_place_opens_setup_then_known_place_reconnects(self):
        await self.wifi.connect(HOME, "correct horse")
        air = self.now()["air"]
        self.air(active=None, air={CAFE: air[CAFE]})
        await self.wifi.step()
        self.assertFalse(self.wifi.setup)  # gives the network a moment first
        self.wifi.offline_since -= module.OFFLINE_GRACE
        await self.wifi.step()
        self.assertTrue(self.wifi.setup)
        self.air(air=air)
        await self.wifi.step()
        self.assertTrue(self.wifi.setup)  # too soon to interrupt
        self.wifi.setup_since -= module.RETRY_SAVED + 1
        self.wifi.last_portal_use = -1e9
        await self.wifi.step()
        self.assertEqual((self.wifi.ssid, self.wifi.setup), (HOME, False))

    async def test_never_interrupts_a_phone(self):
        await self.wifi.start_setup()
        self.wifi.setup_since -= 1e6
        self.wifi.last_portal_use = -1e9
        async def one(): return 1
        self.wifi._phones = one
        await self.wifi.step()
        self.assertEqual(self.now()["active"], SETUP)

    async def test_forget(self):
        await self.wifi.connect(HOME, "correct horse")
        await self.wifi.forget(HOME)
        self.assertEqual(self.names(), set())
        self.assertIsNone(self.wifi.ssid)


if __name__ == "__main__":
    unittest.main()
