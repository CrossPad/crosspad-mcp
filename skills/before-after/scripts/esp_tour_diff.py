#!/usr/bin/env python3
"""Two builds measured with esp_tour.py, side by side.

    esp_tour_diff.py --before b1.json b2.json --after a1.json a2.json

Screens first: a screen counts as changed only when no "before" run looked like
any "after" run, live figures (CPU, a clock) and a list resting a few pixels
further on set aside. Then each figure's median and spread: a change inside the
"before" runs' own spread is not a finding.
"""
import argparse
import json
import re
import statistics


def same(p, q):
    """The same widget; one whose text is a live figure may differ in digits and in width."""
    digits = lambda t: re.sub(r"\d+", "#", t)
    if p == q:
        return True
    return (p["cls"] == q["cls"] and p["text"] != q["text"] and digits(p["text"]) == digits(q["text"])
            and abs(p["x"] - q["x"]) < 10 and p["y"] == q["y"] and abs(p["w"] - q["w"]) < 20 and p["h"] == q["h"])


def alike(x, y):
    if len(x) != len(y):
        return False
    moved = {q["y"] - p["y"] for p, q in zip(x, y) if not same(p, q)}
    return not moved or (len(moved) == 1 and all(
        same(p, q) or same({**p, "y": q["y"]}, q) for p, q in zip(x, y)))


def screens(before, after):
    changed = 0
    for name in before[0]["tree"]:
        olds, news = ([r["tree"][name] for r in runs if name in r["tree"]] for runs in (before, after))
        if any(alike(o, n) for o in olds for n in news):
            continue
        changed += 1
        if not news:
            print(f"  {name}: only before")
            continue
        o, n = olds[0], news[0]
        first = next(((p, q) for p, q in zip(o, n) if not same(p, q)), None)
        show = lambda w: f"{w['cls']} {w['text'][:20]!r} {w['x']},{w['y']} {w['w']}x{w['h']}"
        print(f"  {name}: {len(o)} -> {len(n)} widgets" + (f"; first {show(first[0])} -> {show(first[1])}" if first else ""))
    print(f"screens: {len(before[0]['tree'])}, changed: {changed}\n")


def line(name, before, after, unit):
    if not before or not after:
        return
    b, a = statistics.median(before), statistics.median(after)
    outside = a > max(before) or a < min(before)
    print(f"{name:30}{b:9.1f} ({min(before):.1f}..{max(before):.1f}){a:9.1f} ({min(after):.1f}..{max(after):.1f})"
          f" {100 * (a / b - 1) if b else 0:+6.1f} % {unit}{'  <-- outside' if outside else ''}")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--before", nargs="+", required=True)
    ap.add_argument("--after", nargs="+", required=True)
    a = ap.parse_args()
    before, after = ([json.load(open(f)) for f in files] for files in (a.before, a.after))
    screens(before, after)

    def table(part, get, unit):
        for name in before[0][part]:
            line(f"{name}", *([v for r in runs for x in r[part].get(name, []) if (v := get(x)) is not None]
                              for runs in (before, after)), unit)
        print()

    print("time to open"), table("open", lambda x: x["ms"], "ms")
    print("longest frame while opening"), table("open", lambda x: x["refr_max_us"] / 1000, "ms")
    print("scroll, per drawn pixel"), table("scroll", lambda x: 1000 * x["render_us"] / max(1, x["flush_px"]), "ns")
    print("internal RAM free"), table("mem", lambda x: x["int_free"] / 1000, "kB")
    print("PSRAM free"), table("mem", lambda x: x["psram_free"] / 1000, "kB")
    for side, runs in (("before", before), ("after", after)):
        faults = {n: w["faults"] for r in runs for n, w in r["walk"].items() if w["faults"]}
        print(f"encoder walk, {side}: {faults or 'the focus is on screen everywhere'}")


if __name__ == "__main__":
    main()
