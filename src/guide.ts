// src/guide.ts — the task guide behind crosspad_guide: a hand-written table of
// "when you want X: use these, not those, and what cannot be done". Every entry is
// a confusion the tool-choice eval measured or a trap the project documents; each
// tool it names must exist (guide.test.ts checks the names against the registry).

export interface GuideAvoid { tool: string; why: string }
export interface GuideEntry {
  id: string;
  task: string;
  use: string[];
  avoid: GuideAvoid[];
  not_possible?: string;
  do_instead?: string;
}

interface Row extends GuideEntry {
  /** Phrases (English and Polish) that make the entry a candidate; each hit adds to its score. */
  match: RegExp[];
}

const ROWS: Row[] = [
  {
    id: "verify-change",
    task: "Prove a firmware change works on the board (build, flash, test)",
    match: [/verif|sprawd[źz]\w*.*(dzia|płytk|sprz)|zweryfikuj/i, /build.*flash|zbuduj.*wgraj|flash.*(test|smoke)/i, /(changed|zmieni\w+).*(firmware|kod|code).*(board|płytk)|did i break|czy.*zepsu/i, /end to end|po kolei|whole (flow|chain)/i],
    use: ["crosspad_workflow recipe=verify_change (one call: claim, build, OTA flash, trial-boot check, smoke, release; dry_run=true first to see the plan)"],
    avoid: [
      { tool: "crosspad_hil_run", why: "right after an OTA the image is still in its ~10 s trial boot; a scenario that resets the board inside it makes the bootloader boot the old image and the run passes against the previous firmware" },
      { tool: "crosspad_flash", why: "flashing alone proves nothing: it does not wait for the trial boot to confirm or compare APP_SHA with the build" },
    ],
  },
  {
    id: "flash-esp",
    task: "Flash the ESP32-S3 firmware",
    match: [/\bflash\w*\b.*(esp|firmware|ota)|wgraj|wgrać|flashuj|\bota\b/i, /upload.*firmware/i],
    use: ["crosspad_build platform=idf, then crosspad_flash target=esp transport=ota (preflight and one confirmation; crosspad_task action=wait for the job)"],
    avoid: [
      { tool: "crosspad_flash", why: "transport=uart needs download mode; use ota with the board running" },
    ],
    do_instead: "Not idf.py flash, esptool or tools/ota_flash.py in a shell: crosspad_flash runs the same preflight (revision, port role, stale build) and holds the bench lease.",
  },
  {
    id: "flash-stm",
    task: "Flash the STM32 co-processor",
    match: [/stm\w*.*(flash|wgraj|swd|dfu)|(flash|wgraj).*stm/i, /stm32|st-?link|\bswd\b|\bdfu\b/i],
    use: ["crosspad_build platform=stm, then crosspad_flash target=stm method=swd (ST-Link) or method=dfu (hold pad 1 at boot)"],
    avoid: [{ tool: "crosspad_flash", why: "target=stm takes method, not transport; the ESP-side arguments (device, port, transport) are refused" }],
    do_instead: "Not STM32_Programmer_CLI or openocd in a shell.",
  },
  {
    id: "build",
    task: "Build firmware or the simulator",
    match: [/\bbuild\b|zbuduj|skompiluj|\bcompile\b|kompilac/i],
    use: ["crosspad_build platform=idf (ESP32-S3 firmware), platform=pc (simulator) or platform=stm (STM32)"],
    avoid: [{ tool: "crosspad_build", why: "platform is required and means three different toolchains; mode=fullclean is IDF-only and is needed after an app directory is added or removed" }],
    do_instead: "Not raw idf.py, cmake or ninja: the tool picks the board revision, streams progress and parses the errors.",
  },
  {
    id: "new-app",
    task: "Create a new app",
    match: [/(new|create|make|scaffold|nowa|nową|stw[óo]rz|utw[óo]rz)\w*.*\b(app|aplikac)/i, /\bapp-new\b/i, /\bapp\b.*(from scratch|od zera|template|szablon)/i],
    use: ["crosspad_workflow recipe=new_app params={id, name, visibility?} (scaffold, name length check, fullclean + build; visibility private or public creates a GitHub repo and asks first)"],
    avoid: [
      { tool: "crosspad_apps", why: "it installs apps that already exist in the registry; it creates nothing" },
      { tool: "crosspad_list_apps_source", why: "it lists registered apps, it does not make one" },
    ],
    do_instead: "A registered app name over 31 characters is listed but APP_START never finds it; the recipe refuses an id that would register as one.",
  },
  {
    id: "install-app",
    task: "Install an app from the registry",
    match: [/install\w*.*\bapp|zainstaluj|dodaj.*app|\bapp.*(registry|rejestr)|\bpong\b|submodule add/i],
    use: ["crosspad_workflow recipe=install_app params={app_name} (install, apps.json check, fullclean + build)", "crosspad_apps action=list to see what the registry has"],
    avoid: [{ tool: "crosspad_apps", why: "install alone leaves the build unseen: a new app directory needs fullclean before it is in the image" }],
    do_instead: "Not git submodule add or git clone: the app manager records the app in apps.json.",
  },
  {
    id: "hil-test",
    task: "Run hardware-in-the-loop tests",
    match: [/\bhil\b|smoke|scenario|scenariusz|test\w*.*(board|płytk|hardware|sprz)|churn/i],
    use: ["crosspad_hil_run action=list for the catalog, then action=run scenario=smoke (a task: crosspad_task action=wait)"],
    avoid: [{ tool: "crosspad_hil_run", why: "params.flash rewrites the firmware and asks for confirmation; a scenario that passes with no stimulus in its window proves nothing" }],
    do_instead: "Not crosspad-hil or tools/bench.py test in a shell.",
  },
  {
    id: "trial-boot",
    task: "The board runs the old firmware after a flash, or rebooted back",
    match: [/old (firmware|image|build)|stary (firmware|obraz)|rolled? ?back|rollback|trial|wr[óo]ci[łl]\w* do stare|nothing changed|nic się nie zmieni/i, /app_?sha/i],
    use: ["crosspad_cdc verb=raw cmd=FW_SLOTS (the running slot's state: trial means a reset now rolls it back)", "crosspad_cdc verb=raw cmd=APP_SHA (compare with sha256sum build_<rev>/CrossPad.elf)"],
    avoid: [{ tool: "crosspad_hil_run", why: "a scenario that resets the board inside the trial window is what rolled the image back" }],
    do_instead: "crosspad_workflow recipe=verify_change waits for the confirm and compares APP_SHA itself.",
  },
  {
    id: "bench-lease",
    task: "The bench is busy, or a lease is left held",
    match: [/bench|lease|lock|zaj[ęe]t\w*|busy|dzier[żz]aw|release|zwolnij/i],
    use: ["crosspad_bench_status (who holds it, until when)", "crosspad_bench_claim before hardware work, crosspad_bench_release firmware_left=... when done"],
    avoid: [{ tool: "crosspad_bench_claim", why: "force=true takes the board from a holder that may be mid-test; only for one that is gone" }],
  },
  {
    id: "docs-question",
    task: "Ask how something works in CrossPad",
    match: [/how (does|do|is)|jak (działa|dzia\w+)|explain|wyjaśnij|what is|co to jest|where is .* documented/i],
    use: ["crosspad_docs_search query=... (the written explanation, section by section)", "crosspad_architecture for classes and interfaces"],
    avoid: [{ tool: "crosspad_search_symbols", why: "it finds names in code, not the explanation of how a subsystem works" }],
  },
  {
    id: "code-search",
    task: "Find a symbol, class, interface or its users",
    match: [/symbol|class\b|klas[aęy]|interface|interfejs|who (calls|uses|implements)|reference|find .*(function|funkcj)|gdzie jest/i],
    use: ["crosspad_search_symbols query=...", "crosspad_symbol (clangd: definition, references; needs a build with compile_commands.json)", "crosspad_interface_implementations"],
    avoid: [{ tool: "crosspad_search_symbols", why: "a text match; for who really calls what, ask crosspad_symbol" }],
    do_instead: "Not grep -r across the repos.",
  },
  {
    id: "no-answer-from-board",
    task: "The board does not answer, or no device is found",
    match: [/not (respond|answer|found)|no reply|nie odpowiada|nie widz|brak urz|dead|martw|no cdc|no device|doctor/i],
    use: ["crosspad_devices (what is connected and in which USB profile)", "crosspad_doctor (every environment check with the fixing command)", "crosspad_usb_mode action=set mode=default (the audio profile has no CDC port)"],
    avoid: [{ tool: "crosspad_usb_mode", why: "the serial guard may ask a person on the board to Allow the switch; wait for it" }],
  },
  {
    id: "crash",
    task: "The firmware crashed or keeps rebooting",
    match: [/crash|panic|reboot|bootloop|restart|zawies|wywala|reset(s|uje)/i],
    use: ["crosspad_diagnose_crash (listens on the console and decodes a panic)", "crosspad_cdc verb=raw cmd=RESET_LOG (the reset record)"],
    avoid: [{ tool: "crosspad_console", why: "action=open with reset=true reboots the board and loses the crash you wanted to see" }],
  },
  {
    id: "simulator",
    task: "Run the PC simulator and look at it",
    match: [/simulator|symulator|\bsim\b|screenshot|zrzut|crosspad-pc/i],
    use: ["crosspad_build platform=pc, crosspad_run, then crosspad_screenshot / crosspad_input; crosspad_kill when done"],
    avoid: [{ tool: "crosspad_run", why: "it needs a built binary and can play a real board on USB unless no_midi=true" }],
  },
  {
    id: "deferred-schema",
    task: "A tool call fails with an input validation error, or a tool's schema is not loaded",
    match: [/validation|schema|toolsearch|deferred|invalid(args| input)|nie za[łl]adow|input.*error/i],
    use: ["Load the tool's schema first (Claude Code: ToolSearch with select:<tool name>) and then call it with its parameters"],
    avoid: [{ tool: "crosspad_devices", why: "this tool and crosspad_doctor, crosspad_repo_status, crosspad_architecture, crosspad_docs_search, crosspad_search_symbols, crosspad_guide and crosspad_workflow are loaded upfront; every other tool's schema must be loaded before the first call" }],
  },
  {
    id: "app-wont-start",
    task: "An app is listed but cannot be started by name",
    match: [/(app|aplikacj).*(start|uruchom|nie)|app_start|start_app|31/i],
    use: ["crosspad_cdc verb=app action=list (the exact registered names)", "crosspad_ui action=start_app name=<registered name>"],
    avoid: [{ tool: "crosspad_cdc", why: "APP_START reads the name with %31s: a registered name of 32 characters or more never matches" }],
    do_instead: "Keep a registered app name at 31 characters or fewer.",
  },
  {
    id: "ota-over-ble",
    task: "Update firmware over Bluetooth or SysEx",
    match: [/(flash|ota|update|firmware|wgraj).*(\bble\b|bluetooth|sysex)|(\bble\b|bluetooth|sysex).*(flash|ota|update|firmware|wgraj)/i, /\bble\b|bluetooth|bezprzewod/i],
    use: ["crosspad_flash target=esp transport=ota (OTA over USB CDC)"],
    avoid: [],
    not_possible: "Neither BLE MIDI nor SysEx carries files or OTA: the browser companion and SysEx are a control plane only.",
    do_instead: "OTA runs over the USB CDC port with the board in the default profile.",
  },
];

/** How well a phrasing fits an entry: the number of its phrases that hit. */
function score(r: Row, text: string): number {
  return r.match.reduce((n, re) => n + (re.test(text) ? 1 : 0), 0);
}

export function guideEntries(): GuideEntry[] {
  return ROWS.map(({ match: _m, ...e }) => e);
}

/** Ranked entries for a task phrasing: best score first, ties in table order; at most `limit`. */
export function guideFor(task: string, limit = 3): GuideEntry[] {
  const text = task.trim();
  return ROWS.map((r, i) => ({ r, i, s: score(r, text) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .slice(0, limit)
    .map(({ r }) => { const { match: _m, ...e } = r; return e; });
}
