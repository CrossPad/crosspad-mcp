#!/usr/bin/env python3
"""Shoot the home screen and every app of one simulator binary.

    sim_tour.py --binary bin/CrossPad --out DIR [--only APP ...] [--card DIR] [--kit SUBSTRING]
                [-- --lcd --hires | --fullscreen ...]

Each screen gets a simulator of its own: headless, silent, a scratch profile, a
free port. Nothing of a running CrossPad is touched, nothing carries over from
one app to the next, and the binary shot is the one named. Frames are the panel
alone (320x240, or the display's size with --hires / --fullscreen).
"""
import argparse
import base64
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Sim:
    def __init__(self, binary, flags, card):
        self.tmp = tempfile.TemporaryDirectory(prefix="crosspad-tour-")
        profile = Path(self.tmp.name)
        if card:
            shutil.copytree(card, profile / "card")
        else:
            (profile / "card").mkdir()
        (profile / "device_preferences.json").write_text(json.dumps(
            {"sdcard_path": str(profile / "card"), "pw_takeover_default": False, "fullscreen_hint_shown": True}))
        (profile / "preferences.json").write_text('{"cfg_system/usb_autoconn": 0}')
        port = free_port()
        env = dict(os.environ, CROSSPAD_PROFILE_DIR=str(profile), CROSSPAD_REMOTE_PORT=str(port),
                   CROSSPAD_REMOTE_REQUIRED="1", CROSSPAD_NO_MIDI="1", CROSSPAD_AUDIO="off",
                   CROSSPAD_NO_SPLASH="1", SDL_VIDEODRIVER="dummy", SDL_RENDER_DRIVER="software")
        self.log = open(profile / "log", "w+")
        self.proc = subprocess.Popen([str(binary), *flags], env=env, stdout=self.log, stderr=subprocess.STDOUT)
        end = time.monotonic() + 30
        while True:
            try:
                self.sock = socket.create_connection(("127.0.0.1", port), timeout=20)
                break
            except OSError:
                if self.proc.poll() is not None or time.monotonic() > end:
                    self.log.seek(0)
                    sys.exit("the simulator did not start:\n" + self.log.read()[-2000:])
                time.sleep(0.2)
        self.file = self.sock.makefile("rwb")

    def cmd(self, verb, **kw):
        self.file.write(json.dumps({"cmd": verb, **kw}).encode() + b"\n")
        self.file.flush()
        return json.loads(self.file.readline())

    def settled(self, tries=8):
        """A frame that repeats: not one caught while the screen was being built."""
        prev = None
        for _ in range(tries):
            time.sleep(0.7)
            frame = base64.b64decode(self.cmd("screenshot", region="lcd")["data"])
            if frame == prev:
                break
            prev = frame
        return prev

    def close(self):
        self.sock.close()
        self.proc.terminate()
        try:
            self.proc.wait(5)
        except subprocess.TimeoutExpired:
            self.proc.kill()
        self.log.close()
        self.tmp.cleanup()


def main():
    argv = sys.argv[1:]
    cut = argv.index("--") if "--" in argv else len(argv)
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--binary", required=True, type=Path)
    ap.add_argument("--out", required=True, type=Path)
    ap.add_argument("--only", nargs="*", help="just these apps (app_list names; 'home' for the launcher)")
    ap.add_argument("--card", type=Path, help="an SD card folder, copied for each instance")
    ap.add_argument("--kit", help="load the first kit whose name holds this (any case) before each shot")
    a = ap.parse_args(argv[:cut])
    flags = argv[cut + 1:]
    binary = a.binary.resolve()
    a.out.mkdir(parents=True, exist_ok=True)

    sim = Sim(binary, flags, a.card)
    apps = sim.cmd("app_list")["apps"]
    sim.close()

    bad = []
    for name in a.only or ["home"] + [n for n in apps if n != "Power OFF"]:
        sim = Sim(binary, flags, a.card)
        try:
            if a.kit:
                hit = next((k for k in sim.cmd("kit_list")["kits"] if a.kit.lower() in k["name"].lower()), None)
                if hit is None:
                    sys.exit(f"no kit holds {a.kit!r} in its name")
                sim.cmd("kit_load", kit=hit["id"])
                while sim.cmd("kit_status").get("loading"):
                    time.sleep(0.5)
            if name != "home" and not sim.cmd("app_start", name=name).get("ok"):
                bad.append(name)
                continue
            file = a.out / ("00_home.png" if name == "home" else f"{name}.png")
            file.write_bytes(sim.settled())
            print(file)
        finally:
            sim.close()
    if bad:
        print("did not open:", " ".join(bad), file=sys.stderr)
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
