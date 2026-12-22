---
name: before-after
description: "Prove a CrossPad change did or did not regress the UI and its rendering speed, by capturing the same screens and the same benchmark on the build before the change and the build after it. Use this whenever a change could move pixels or cost frames — fonts, themes, styles, LVGL widgets, launcher or app layout, draw code, kit selector, status bar — and whenever anyone asks \"did this break the layout\", \"is it slower\", \"screenshot every app\", \"show me before and after\", \"check FPS before and after\", or \"did I introduce a regression\". Also use it when a change is expected to be invisible and you want evidence that it is. Covers three questions: per-app screenshots from the crosspad-pc simulator (layout, and nothing lost to the encoder), an LVGL_STATS scroll benchmark on the board (speed) and the firmware size against the app slot, because the simulator is far too fast to show a rendering cost, and the board is where a regression counts."
---

# Before/after on CrossPad

Three questions, three instruments, and they do not substitute for each other:

| question | instrument | why not the other one |
|---|---|---|
| did anything move on screen? | crosspad-pc simulator, one screenshot per app; on the board `esp_tour.py` | the simulator is quicker, the board is the proof (its own LVGL version, card and memory) |
| did drawing get more expensive? | `LVGL_STATS` on the board while scrolling | the host is orders of magnitude faster than an ESP32-S3; a real cost vanishes into it |
| did it get bigger? | the two builds' `.bin` and `.map` | the simulator's binary says nothing about flash or internal RAM |

Scripts live in `scripts/` next to this file. Resolve them relative to SKILL.md
(`<crosspad-mcp>/skills/before-after/scripts/` in the repo, or
`~/.claude/skills/before-after/scripts/` when installed).

## The rule that makes the rest work

**Build the "before" artifact first, keep it, and prove which one you are
talking to.** Almost every wasted hour in this workflow comes from comparing a
build against itself. Copy the pre-change binary somewhere before you touch
anything (`cp bin/CrossPad /tmp/CrossPad_before`), or reconstruct it by
reverting your edit, building, copying, and restoring. If the change is already
committed, `git stash` or a worktree gives you the same thing.

Keep the simulator binary of "before" (`cp bin/CrossPad bin/CrossPad-before`,
which `crosspad_run binary=before` can start too) and the firmware's
`CrossPad.bin` and `CrossPad.map`.

## Part 1 — layout, in the simulator

```bash
python3 scripts/sim_tour.py --binary ~/GIT/crosspad-pc/bin/CrossPad-before --out /tmp/ab/before
python3 scripts/sim_tour.py --binary ~/GIT/crosspad-pc/bin/CrossPad        --out /tmp/ab/after
python3 scripts/compare_shots.py /tmp/ab/before /tmp/ab/after
```

Each screen is shot in a headless, silent instance of its own, so a running
CrossPad is left alone. 320x240 is the board's picture, pixel for pixel. A
change that touches layout has other sizes to prove: add `-- --fullscreen`
(480x270) and `-- --lcd --hires` (1280x720) with their own `--out`.

Then read the numbers with your eyes on the composites, not only on the
percentages. A 1 px line-height change lights up most of a text-heavy screen
(10 % or more) and is completely benign; a 1 % change concentrated in one
bounding box can be a clipped glyph. Screens whose content is live — a console,
a test report, a level meter — differ every run; note them once. To prove a
*text* change, `--card DIR --kit NAME` loads a kit whose name carries the
characters in question (shoot `--only KitSelector`).

**Nothing became unreachable.** A screenshot does not show that the encoder
still gets everywhere. crosspad-pc's walk does, with only the knob and the
power button:

```bash
cd ~/GIT/crosspad-pc
python3 scripts/encoder_walk.py --core --binary bin/CrossPad        # the shared parts, about a minute
python3 scripts/encoder_walk.py --apps Sampler,Mixer --mode hires   # what you touched; no flags = every app
```

It reports `lost`, `off-screen`, `covered`, `invisible`, `unreachable` and
`trapped`; `budget` only means `--budget` seconds ran out. Compare with the
same run on the before binary: a finding that is new is yours.

## Part 2 — rendering cost, on the board

```bash
cd ~/GIT/platform-idf
python3 tools/bench.py flash && python3 tools/bench.py ready
python3 scripts/esp_scroll_fps.py --rounds 8 --label after1 --out /tmp/ab/after1.json
```

Flash the other build, run it again, then **flash back and run both again**.
One A/B is not enough: the run-to-run spread on a board is around 5 %, so a
single pair can show either sign. A/B/A/B costs two extra OTA flashes (~30 s
each) and turns a guess into a measurement.

```bash
python3 scripts/esp_fps_report.py --before /tmp/ab/before*.json --after /tmp/ab/after*.json
```

The verdict to trust is **time per drawn pixel**. Frames per second is bounded
by how fast the host can push `ENC_ROTATE` over CDC, and the pixels redrawn
differ between runs; dividing render time by flushed pixels removes both. When
the after spread sits inside the before spread, there is no regression this
benchmark can see — say exactly that, rather than claiming an improvement from
a median that moved 3 %.

The whole board in one go -- every app's first screen and the ones behind it, opening times, free memory, scroll
cost, the encoder's focus (one step at a time and in a quick spin) -- is `esp_tour.py OUT.json` on each build (boot it first, about 15 min) and
`esp_tour_diff.py --before b1.json b2.json --after a1.json a2.json`; `--only scroll,walk` for a part, `--shots` for pictures.

Run the harness through `crosspad-hil`'s interpreter (it owns the CDC link):
`~/GIT/crosspad-hil/.venv/bin/python scripts/esp_scroll_fps.py …`.

## Part 3 — size

```bash
ls -l before/CrossPad.bin build_v2/CrossPad.bin
python -m esp_idf_size build_v2/CrossPad.map --diff before/CrossPad.map             # flash, D/IRAM
python -m esp_idf_size build_v2/CrossPad.map --diff before/CrossPad.map --archives  # which library
```

`python` is ESP-IDF's (after `. export.sh`). The image must fit the app slot:
`ota_0`/`ota_1` in `partitions_16mb.csv` are `0x380000` = 3 670 016 bytes, so
report what is left, not only the growth. Internal RAM (D/IRAM) is the scarce
one; a few hundred new bytes there matter more than some kB of flash.

## Traps

| symptom | cause | fix |
|---|---|---|
| before and after are pixel-identical when they should differ | the same binary twice, or a script that talked to an already running simulator | `sim_tour.py --binary`, which starts its own on a free port |
| `pkill -x CrossPad` kills nothing | the process's `comm` is `Scheduler`, not `CrossPad` | stop it by port (`crosspad_kill port=`) or PID |
| a screenshot shows the screen half built | the simulator answers with what it last rendered | require a frame that repeats (`sim_tour.py` does) |
| FPS "improved" by 10 % | that is the noise floor | A/B/A/B, and judge on ns per drawn pixel |

## Reporting

Give the reader the composites and one table. State the size as bytes against the
slot, the layout verdict per screen (unchanged / shifted by N px / clipped)
and the speed verdict as a range, not a point: "after 2544–2818 ns per drawn pixel, before 2636–3211 — the
after spread is inside the before spread" is a claim someone can check. Name
the screens you excluded as live content, and say how many rounds and how many
flashes the numbers came from.

More detail: `reference/pc-screenshots.md` for the simulator's control
protocol and what each script does, `reference/esp-perf.md` for what
`LVGL_STATS` reports and how to build a benchmark for something other than
list scrolling.
