#!/usr/bin/env python3
"""Stands in for nmcli in tests. The pretend radio lives in $FAKE_WIFI (JSON)."""
import json, os, sys, time, uuid

path = os.environ["FAKE_WIFI"]
w = json.load(open(path))
esc = lambda s: s.replace("\\", "\\\\").replace(":", "\\:")
def done(code=0, out="", err=""):
    json.dump(w, open(path, "w"))
    if out: print(out)
    if err: print(err, file=sys.stderr)
    sys.exit(code)

full = sys.argv[1:]
w["log"].append(full)
a = full[:]
opts = {}
while a and a[0].startswith("-"):
    o = a.pop(0)
    if o in ("-f", "-g", "-w"): opts[o] = a.pop(0)
find = lambda k: next((c for c in w["saved"] if k in (c["uuid"], c["name"])), None)
time.sleep(w.get("delay", 0))

if a == ["device"]:
    name = w["active"]
    done(0, f"wlan0:wifi:{'connected' if name else 'disconnected'}:{esc(name or '')}\nlo:loopback:connected (externally):lo")
if a[:3] == ["device", "wifi", "list"]:
    done(0, "\n".join(f"{esc(s)}:{n['signal']}:{n['security']}" for s, n in w["air"].items()))
if a[:2] == ["connection", "show"] and len(a) == 2:
    f = opts["-f"].split(",")
    done(0, "\n".join(":".join({"UUID": c["uuid"], "TYPE": "802-11-wireless", "NAME": esc(c["name"])}[k] for k in f) for c in w["saved"]))
if a[:2] == ["connection", "show"]:
    c = find(a[2]); done(0, esc(c["ssid"]) if c else "")
if a[:2] == ["connection", "add"]:
    w["saved"].append({"uuid": str(uuid.uuid4()), "name": a[a.index("con-name") + 1], "ssid": a[a.index("ssid") + 1]}); done()
if a[:2] == ["connection", "modify"]: done()
if a[:2] == ["connection", "delete"]:
    c = find(a[2]); w["saved"].remove(c)
    if w["active"] == c["name"]: w["active"] = None
    done()
if a[:2] == ["connection", "down"]:
    if w["active"] == a[2]: w["active"] = None; done()
    done(10, "", "not active")
if a[:2] == ["connection", "up"]:
    c = find(a[2])
    if c["name"] == "lovebox-setup" or c["ssid"] in w["air"]: w["active"] = c["name"]; done()
    done(4, "", "Error: Connection activation failed")
if a[:3] == ["device", "wifi", "connect"]:
    ssid = a[3]; pw = a[a.index("password") + 1] if "password" in a else ""
    net = w["air"].get(ssid) or (w["hidden"].get(ssid) if "hidden" in a else None)
    if not net: done(10, "", f"Error: No network with SSID '{ssid}' found.")
    c = find(ssid)
    if not c: c = {"uuid": str(uuid.uuid4()), "name": ssid, "ssid": ssid}; w["saved"].append(c)
    if net.get("password", "") != pw: w["active"] = None; done(4, "", "Error: Connection activation failed: Secrets were required, but not provided")
    w["active"] = ssid; done()
done(2, "", f"fake nmcli doesn't know {full}")
