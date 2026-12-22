#!/usr/bin/env python3
"""Every app of the board now running, measured: what is on its first screen,
how long it takes to open, the memory it leaves, what a scroll costs, and
whether the encoder's focus is always there and on screen.

    ~/GIT/crosspad-hil/.venv/bin/python esp_tour.py OUT.json [--song NAME] [--shots]

Run it on the build before and the build after, each twice, then
esp_tour_diff.py. It makes no sound and presses nothing but navigation; it
opens --song (a bench song, never the user's) so that every run draws the same
content. Boot the board first: free memory after hours of use is another figure.
"""
import argparse
import json
import subprocess
import sys
import time
from pathlib import Path

from crosspad_hil import verbs
from crosspad_hil.cdc import CdcLink
from crosspad_hil.devices import discover

# Screens behind an app's first one: name -> steps, from the home screen. A
# number waits, "@App" starts one, "x,y" taps, anything else is a CDC verb.
# Never EDIT on the kit browser's "+ NEW" row: it makes a kit on the card.
SCREENS = {
    "drawer": ["TOUCH_DRAG 160 45 160 220 300", 1],
    "status bar": ["TOUCH_DRAG 300 20 20 20 250", 1],
    "settings: display": ["@Settings", "160,100"],
    "settings: audio": ["@Settings", "160,140"],
    "settings: usb": ["@Settings", "160,180"],
    "settings: pads": ["@Settings", "160,220"],
    "kit browser: drums": ["@KitSelector", "40,103"],
    "kit browser: card": ["@KitSelector", "40,103", "160,115", "240,224"],
    "file explorer": ["@Recorder", "261,56", 1],
    "mixer: in": ["@Mixer", "40,56"],
    "mixer: out": ["@Mixer", "160,56"],
    "mixer: presets": ["@Mixer", "280,56"],
    "arrange: mix": ["@Arrange", "240,56"],
}
SKIP = ("Power OFF",)
SCROLL = ("KitSelector", "Settings", "Instructions", "Arrange", "Sequencer")


class Board:
    def __init__(self):
        self.link = None
        self.open()

    def open(self):
        devs = [d for d in discover() if d.ports.cdc]
        if not devs:
            sys.exit("no board with a CDC port")
        self.link = CdcLink(devs[0].ports.cdc.path)
        self.link.open()
        self.link.wait_ready()

    def ask(self, cmd, expect="OK", tries=8):
        """The reply line; asked again while the UI holds LVGL."""
        for left in range(tries - 1, -1, -1):
            try:
                return self.link.transact(cmd, expect=expect, timeout_s=5).line
            except Exception:
                if not left:
                    raise
                time.sleep(0.5)

    def numbers(self, cmd, expect):
        pairs = (t.split("=", 1) for t in self.ask(cmd, expect).split() if "=" in t)
        return {k: int(v) for k, v in pairs if v.lstrip("-").isdigit()}

    def tree(self):
        for _ in range(12):
            try:
                return verbs.ui_tree(self.link)["nodes"]
            except Exception:
                time.sleep(0.5)
        sys.exit("UI_TREE never answered")

    def focus(self, read=verbs.enc_focus):
        """Asked again while the UI holds LVGL."""
        for left in range(7, -1, -1):
            try:
                return read(self.link)
            except Exception:
                if not left:
                    raise
                time.sleep(0.5)

    def home(self):
        self.ask("APP_STOP")
        time.sleep(1)

    def start(self, app):
        """Milliseconds until the app runs; None when it does not in 10 s."""
        t = time.perf_counter()
        self.ask("APP_START " + app)
        while time.perf_counter() - t < 10:
            running = self.ask("UI_STATE", "UI:").partition("app=")[2]
            if running.split()[:1] == app.split()[:1]:
                return (time.perf_counter() - t) * 1000
            time.sleep(0.002)
        return None

    def steps(self, steps):
        for s in steps:
            if isinstance(s, (int, float)):
                time.sleep(s)
            elif s.startswith("@"):
                self.start(s[1:])
                time.sleep(1.5)
            elif s[0].isdigit():
                self.ask("TOUCH_TAP " + s.replace(",", " "))
                time.sleep(1.2)
            else:
                self.ask(s)

    def shot(self, path, puller):
        """SCREENSHOT onto the card, then off it with platform-idf's fs_transfer.py."""
        self.ask("SCREENSHOT", "SCREENSHOT:")
        self.link.close()
        for _ in range(3):
            if subprocess.run([sys.executable, puller, "pull", "/sdcard/crosspad/screen.bmp", str(path)],
                              capture_output=True).returncode == 0:
                break
            time.sleep(1)
        self.open()


def focus_fault(b):
    """What is wrong with the encoder's focus now; "" when nothing is."""
    at = b.focus()["ptr"]
    group = b.focus(verbs.enc_group)["group"]
    entry = next((e for e in group if e["ptr"] == at), None)
    if not entry:
        return "nothing has the focus"
    nodes = b.tree()
    same = [n for n in nodes if all(n[k] == entry.get(k) for k in "xywh")]
    if not same:
        return f"on a hidden object: {entry['label']!r}"
    node = max(same, key=lambda n: (n["focused"], n["interactive"]))
    by = {n["i"]: n for n in nodes}
    x1, y1, x2, y2 = node["x"], node["y"], node["x"] + node["w"], node["y"] + node["h"]
    w, h, p = node["w"], node["h"], node["parent"]
    while p in by:
        q = by[p]
        x1, y1 = max(x1, q["x"]), max(y1, q["y"])
        x2, y2 = min(x2, q["x"] + q["w"]), min(y2, q["y"] + q["h"])
        w, h, p = min(w, q["w"]), min(h, q["h"]), q["parent"]
    if x2 - x1 < w * 7 / 8 or y2 - y1 < h * 7 / 8:
        return f"cut off: {entry['label']!r} shows {x2 - x1}x{y2 - y1} of {node['w']}x{node['h']}"
    return "" if node["focused"] else f"not shown as focused: {entry['label']!r}"


def walk(b):
    """Once round the encoder's group and a little back; the faults met."""
    count = len(b.focus(verbs.enc_group)["group"])
    turns = [1] * min(count + 2, 40) + [-1] * min(count + 2, 8)
    faults = [focus_fault(b)]
    for d in turns:
        b.ask(f"ENC_ROTATE {d}")
        time.sleep(0.3)
        faults.append(focus_fault(b))
    faults.append(dead_after_spin(b, count))
    return {"group": count, "faults": sorted({f for f in faults if f})}


def dead_after_spin(b, count):
    """A quick spin, several steps in one read, must not leave the encoder on
    something no turn leaves (steps one at a time never show it)."""
    for i in range(150):
        b.link.send(f"ENC_ROTATE {1 if (i // 35) % 2 == 0 else -1}")
        time.sleep(1 / 30)
    time.sleep(0.6)
    at = b.focus()
    b.ask("LVGL_STATS", "LVGLSTATS:")
    for d in (1, 1, -1, -1, -1):
        b.ask(f"ENC_ROTATE {d}")
        time.sleep(0.3)
        if b.focus()["ptr"] != at["ptr"]:
            return ""
    drawn = b.numbers("LVGL_STATS", "LVGLSTATS:")["flush_px"]   # a text or a list that turns draws far more
    return f"dead after a quick spin: {at['label']!r}" if count > 1 and drawn < 5000 else ""


def scroll(b, rounds, steps=150, sweep=35):
    out = []
    for r in range(rounds + 1):   # the first is a warm-up
        b.ask("LVGL_STATS", "LVGLSTATS:")
        t = time.monotonic()
        for i in range(steps):   # 30 a second, sent and not waited for
            time.sleep(max(0, t + i / 30 - time.monotonic()))
            b.link.send(f"ENC_ROTATE {1 if (i // sweep) % 2 == 0 else -1}")
        time.sleep(0.6)
        s = b.numbers("LVGL_STATS", "LVGLSTATS:")
        s["seconds"] = time.monotonic() - t
        if r:
            out.append(s)
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("out", type=Path)
    ap.add_argument("--song", default="PERF_TEST", help="platform-idf's tools/hil_perf_song.py makes it")
    ap.add_argument("--visits", type=int, default=5)
    ap.add_argument("--rounds", type=int, default=5)
    ap.add_argument("--only", default="open,screens,scroll,walk")
    ap.add_argument("--shots", action="store_true", help="a picture of every screen beside OUT")
    ap.add_argument("--idf", type=Path, default=Path.home() / "GIT/platform-idf", help="for --shots")
    a = ap.parse_args()
    parts = a.only.split(",")
    pics = a.out.with_suffix("")
    if a.shots:
        pics.mkdir(parents=True, exist_ok=True)

    b = Board()
    was = b.ask("ASONG", "ASONG:").rpartition("project=")[2].strip()
    r = {"sha": b.ask("APP_SHA", "APPSHA:").split()[-1], "tree": {}, "open": {}, "mem": {}, "scroll": {}, "walk": {}}

    def keep(name):
        r["tree"][name] = b.tree()
        if a.shots:
            b.shot(pics / (name.replace(" ", "_").replace(":", "") + ".bmp"), a.idf / "tools/fs_transfer.py")

    try:
        b.ask("ASONG OPEN " + a.song, "ASONG:")
        time.sleep(5)
        b.home()
        # Firmware last: without memory for the WiFi its message stays over the apps after it.
        apps = sorted((x for x in verbs.app_list(b.link)["apps"] if x not in SKIP), key="Firmware".__eq__)
        r["mem"]["home, first"] = [b.numbers("MEM", "MEM:")]
        keep("home")
        for app in SCROLL if "scroll" in parts else ():
            b.start(app)
            time.sleep(1.5)
            r["scroll"][app] = scroll(b, a.rounds)
            b.home()
        for visit in range(a.visits if "open" in parts else 0):
            for app in apps:
                b.ask("LVGL_STATS", "LVGLSTATS:")
                ms = b.start(app)
                time.sleep(1.5)
                r["open"].setdefault(app, []).append({"ms": ms, **b.numbers("LVGL_STATS", "LVGLSTATS:")})
                r["mem"].setdefault(app, []).append(b.numbers("MEM", "MEM:"))
                if not visit:
                    keep(app)
                b.home()
            print("visit", visit + 1, flush=True)
        for name, steps in SCREENS.items() if "screens" in parts else ():
            b.steps(steps)
            keep(name)
            b.ask("PWR_GESTURE CLICK")
            if name == "status bar":
                b.ask("TOUCH_DRAG 20 20 300 20 250")
            time.sleep(1)
            b.home()
        for app in ["home", *apps] if "walk" in parts else ():
            if app != "home":
                b.start(app)
                time.sleep(2)
            r["walk"][app] = walk(b)
            print("walk", app, r["walk"][app], flush=True)
            b.home()
        r["mem"]["home, last"] = [b.numbers("MEM", "MEM:")]
    finally:
        if was and was != a.song:
            b.ask("ASONG OPEN " + was, "ASONG:")
        b.link.close()
        a.out.write_text(json.dumps(r))


if __name__ == "__main__":
    main()
