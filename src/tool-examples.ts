// One call a person would really make, per tool (two where a tool has clearly
// different uses): the arguments of a `tools/call` request and a line on what
// it does. docs/TOOLS.md is generated from this file and from the server's own
// tool list; src/tool-reference.test.ts checks every example against the schema
// the server publishes (and against the stricter per-action schema of the tools
// that have one), so an example cannot outlive a renamed parameter.
//
// Conventions: device ids are `dev_1a2b`, paths are repo-relative, and a value
// that only exists at run time (a task or console handle, a confirmation token)
// is an obviously made-up one, which the note says.
//
// Development only, like tool-table.ts: package.json keeps it out of the package.

export interface ToolExample {
  /** One line, 20-120 characters: what the call does, and what to know about it. */
  note: string;
  arguments: Record<string, unknown>;
}

export const TOOL_EXAMPLES: Record<string, ToolExample[]> = {
  // core
  crosspad_devices: [{ note: "Lists the attached boards and which one is picked implicitly; the first call of a session.", arguments: {} }],
  crosspad_doctor: [{ note: "Runs every environment check; each failed check carries the command that fixes it.", arguments: { action: "check" } }],
  crosspad_snapshot: [{ note: "Apps, kit and memory of the attached board in one call, without the slower sections.", arguments: { target: "device", include: ["apps", "kit", "mem"] } }],
  crosspad_build: [
    { note: "Incremental build of the PC simulator.", arguments: { platform: "pc", mode: "incremental" } },
    { note: "Builds the ESP32-S3 firmware for a v2 board; without `board` the connected board decides.", arguments: { platform: "idf", board: "v2" } },
  ],
  crosspad_flash: [
    { note: "OTA flash of the newest build, then waits for the boot markers. Answers with a confirmation first.", arguments: { target: "esp", transport: "ota", wait_boot: true } },
    { note: "Flashes the STM32 bridge over ST-Link. Answers with a confirmation first; the USB console drops meanwhile.", arguments: { target: "stm", method: "swd", build_type: "Release" } },
  ],
  crosspad_guide: [{ note: "Which tool a task wants, which to avoid and why; Polish works too.", arguments: { task: "sprawdź czy moja zmiana działa na płytce" } }],
  crosspad_workflow: [
    { note: "Lists the recipes with their steps and parameters; changes nothing.", arguments: { recipe: "list" } },
    { note: "The plan and the call-time preflight of a verify run; nothing is built, claimed or asked.", arguments: { recipe: "verify_change", dry_run: true } },
    { note: "Builds, OTA flashes, waits out the trial boot and runs smoke, after one confirmation; poll the task it returns.", arguments: { recipe: "verify_change", params: { scenarios: ["smoke"] } } },
    { note: "Creates a local app from the template and builds the firmware with it.", arguments: { recipe: "new_app", params: { id: "tone-demo", name: "Tone Demo" } } },
    { note: "Installs a registry app and builds; the second line of defence is the apps.json check.", arguments: { recipe: "install_app", params: { app_name: "pong" } } },
  ],
  crosspad_repo_status: [{ note: "Which CrossPad repos are cloned and how each is set up, with branch, dirty files and submodule sync.", arguments: {} }],
  crosspad_task: [{ note: "Waits up to a minute for a build or flash job. `task_3` is made up: use the handle the job returned.", arguments: { action: "wait", task: "task_3", timeout_ms: 60000 } }],
  crosspad_confirm: [
    {
      note: "Approves a pending action. Token and summary here are made up: copy both from the confirmation_required reply.",
      arguments: {
        token: "cfm_1700000000000_0123456789abcdef_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        summary: "Flash build_v2/CrossPad.bin to the only CrossPad over OTA?",
      },
    },
  ],
  crosspad_bench_claim: [{ note: "Takes the shared board for half an hour; the purpose is what other sessions read while they queue.", arguments: { holder: "platform-idf-docs", purpose: "smoke test after an OTA of a feature branch, ~20 min", ttl_min: 30 } }],
  crosspad_bench_release: [{ note: "Gives the board back and records what is on it for the next session.", arguments: { firmware_left: "ESP: platform-idf main, unchanged; STM unchanged" } }],
  crosspad_bench_status: [{ note: "Who holds the board, who is queued, and the last five leases.", arguments: { history: 5 } }],

  // device
  crosspad_cdc: [
    { note: "Reads the loaded kit's status from the board; a typed verb answers with parsed fields.", arguments: { verb: "kit", action: "status" } },
    { note: "Starts an app by the name `app list` shows and waits up to 3 s for the board to confirm.", arguments: { verb: "app", action: "start", name: "Sampler", wait_s: 3 } },
  ],
  crosspad_console: [{ note: "Opens the STM console and reboots the board so the log starts at boot; the reply's handle feeds read and expect.", arguments: { action: "open", reset: true } }],
  crosspad_ui: [{ note: "Opens an app by name and returns a fresh snapshot, whose `ui.group` refs drive the next step.", arguments: { action: "start_app", name: "Sampler" } }],
  crosspad_midi: [{ note: "Sends a note on, middle C at velocity 100, to the board's USB MIDI. Send `on: false` to release it.", arguments: { target: "device", action: "note", note: 60, vel: 100, on: true } }],
  crosspad_usb_mode: [{ note: "Switches back to the profile with a CDC port, which every cdc and console call needs.", arguments: { action: "set", mode: "default" } }],
  crosspad_audio_route: [{ note: "Reads the codecs' routing, volumes and mutes; nothing is changed.", arguments: { action: "query" } }],
  crosspad_diagnose_crash: [{ note: "Listens on the board's console for ten seconds and decodes a panic, if one comes.", arguments: { device: "dev_1a2b", seconds: 10 } }],

  // hil
  crosspad_hil_run: [
    { note: "Lists the scenario catalog with the parameters each scenario takes.", arguments: { action: "list" } },
    { note: "Starts the smoke scenario as a task; poll it with `crosspad_task`. Nothing is flashed without params.flash.", arguments: { action: "run", scenario: "smoke" } },
  ],
  crosspad_hil_triage: [{ note: "Second opinion on a finished run. `task_7` is made up: use the task a hil_run returned.", arguments: { task: "task_7", console_lines: 60 } }],
  crosspad_capture: [{ note: "Records five seconds of what the board plays, over its own USB audio, into a WAV.", arguments: { action: "start", seconds: 5, preset: "headphone" } }],
  crosspad_analyze: [{ note: "Checks a recording for silence. The path is the one `crosspad_capture` returns on stop.", arguments: { kind: "silence", wav: "hil_logs/cap_1.wav" } }],
  crosspad_stimulus: [{ note: "Plays pads 0 to 3 in turn, four hits a second for five seconds, as a background job.", arguments: { action: "start", pads: [0, 1, 2, 3], rate_hz: 4, seconds: 5 } }],
  crosspad_ble: [{ note: "Scans for the board from this computer's Bluetooth radio for five seconds.", arguments: { action: "scan", timeout_s: 5 } }],

  // sim
  crosspad_run: [{ note: "Starts the built simulator without opening a MIDI port, so it cannot play a real board on USB.", arguments: { no_midi: true } }],
  crosspad_kill: [{ note: "Stops the simulator listening on the default control port; another instance survives.", arguments: {} }],
  crosspad_check: [{ note: "Says whether the simulator build is stale before a rebuild is spent on it.", arguments: { platform: "pc" } }],
  crosspad_screenshot: [{ note: "Saves the 320x240 screen of the running simulator as launcher.png under the repo's screenshots folder.", arguments: { region: "lcd", filename: "launcher.png" } }],
  crosspad_input: [{ note: "Clicks the middle of the screen, in LCD pixels, holding the button for 120 ms.", arguments: { action: "click", x: 160, y: 120, hold_ms: 120 } }],
  crosspad_stats: [{ note: "Reads pad state, heap, apps and the active pad logic of the running simulator.", arguments: { view: "stats" } }],
  crosspad_settings_get: [{ note: "Reads the display settings of the running simulator.", arguments: { category: "display" } }],
  crosspad_settings_set: [{ note: "Sets the LCD brightness to 80 on the running simulator and returns the value it now holds.", arguments: { key: "lcd_brightness", value: 80 } }],
  crosspad_test_run: [{ note: "Builds and runs the Catch2 cases tagged [settings] of crosspad-pc.", arguments: { filter: "[settings]" } }],
  crosspad_log: [{ note: "Runs the simulator for five seconds and returns up to 100 lines of its output.", arguments: { target: "pc", timeout_seconds: 5, max_lines: 100 } }],

  // code
  crosspad_docs_search: [{ note: "Finds the written-down explanation of how kits load, section by section.", arguments: { query: "kit load async", limit: 3 } }],
  crosspad_architecture: [{ note: "Lists every class implementing a core interface, with its file and platform.", arguments: { action: "implementations", interface_name: "IPadLogicHandler" } }],
  crosspad_symbol: [{ note: "Asks clangd who refers to PadManager in the ESP-IDF build; needs a build with compile_commands.json.", arguments: { action: "references", symbol: "PadManager", project: "idf" } }],
  crosspad_search_symbols: [{ note: "Finds class definitions whose name contains PadManager in crosspad-core.", arguments: { query: "PadManager", kind: "class", repos: ["crosspad-core"] } }],
  crosspad_list_interfaces: [{ note: "Lists the I*-prefixed interfaces of crosspad-core.", arguments: {} }],
  crosspad_interface_implementations: [{ note: "Finds the classes implementing IPadLogicHandler across the repos, with file and platform.", arguments: { interface_name: "IPadLogicHandler" } }],
  crosspad_capabilities: [{ note: "Lists the Capability flags and which of them each platform sets.", arguments: {} }],
  crosspad_list_apps_source: [{ note: "Lists the apps registered with REGISTER_APP in the ESP-IDF sources.", arguments: { platform: "idf" } }],

  // git
  crosspad_repo_diff: [{ note: "Shows how far crosspad-core has drifted from the commit platform-idf pins.", arguments: { submodule: "crosspad-core", parent: "platform-idf" } }],
  crosspad_submodule_update: [{ note: "Moves crosspad-core in platform-idf to origin/main and stages it; leaves local commits behind on a detached HEAD.", arguments: { submodule: "crosspad-core", repo: "idf", branch: "main" } }],
  crosspad_commit: [{ note: "Stages the submodule pointer and commits it in platform-idf. It never pushes.", arguments: { repo: "idf", message: "Bump crosspad-core", files: ["components/crosspad-core"] } }],

  // apps
  crosspad_apps: [
    { note: "Lists the registry's apps for platform-idf with their installation status; reads JSON only.", arguments: { action: "list", platform: "idf" } },
    { note: "Installs an app as a submodule of platform-idf at the default ref; needs the gh CLI signed in.", arguments: { action: "install", platform: "idf", app_name: "sequencer" } },
  ],
  crosspad_apps_list: [{ note: "Lists the registry's apps with their installation status on every detected platform.", arguments: { show_all: false } }],
  crosspad_apps_install: [{ note: "Installs the sequencer app as a submodule of platform-idf; needs the gh CLI signed in.", arguments: { platform: "idf", app_name: "sequencer" } }],
  crosspad_apps_remove: [{ note: "Removes the sequencer submodule from platform-idf; run a fullclean before the next build.", arguments: { platform: "idf", app_name: "sequencer" } }],
  crosspad_apps_update: [{ note: "Updates every installed app of platform-idf; one app is `app_name` instead.", arguments: { platform: "idf", update_all: true } }],
  crosspad_apps_sync: [{ note: "Rebuilds platform-idf's apps.json from the submodules that exist on disk.", arguments: { platform: "idf" } }],

  // trace
  crosspad_trace: [
    { note: "Checks the ST-Link, pyOCD and ELF setup of the tracer; run it before anything else.", arguments: { action: "doctor" } },
    { note: "Starts a background trace of two variables at 100 Hz; read it with action=read, end it with action=stop.", arguments: { action: "start", signals: ["s_vbat_mv", "s_inputs[0]"], rate_hz: 100 } },
  ],
};
