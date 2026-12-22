# Which tool for which task

53 tools, all listed from the start (nothing to enable). Every tool, with what
it needs and its safety tier, generated from the server itself:
[the tool reference](../../../docs/USAGE.md#tools); each tool's parameters and a
valid call: [the per-tool reference](../../../docs/TOOLS.md). This page only routes.

| Task | Start with | Then |
|---|---|---|
| Is anything set up? | `crosspad_doctor` | each failed check carries its `fix` |
| Which board, which USB mode? | `crosspad_devices` | `crosspad_usb_mode` to switch profile |
| Touching a shared board | `crosspad_bench_claim` | `crosspad_bench_release` with `firmware_left` when done |
| Firmware change on the board | `crosspad_workflow recipe=verify_change` (`dry_run=true` first) | one task: bench, build, OTA, trial boot + `APP_SHA`, smoke, release; by hand: `crosspad_build platform=idf`, `crosspad_flash target=esp`, wait for FW_SLOTS `confirmed`, `crosspad_hil_run scenario=smoke` |
| A new app, or one from the registry | `crosspad_workflow recipe=new_app` / `install_app` | the result's `steps`; then flash and `crosspad_ui action=start_app` |
| Which tool for this? | `crosspad_guide task="..."` | the entry's `use`, `avoid` and `not_possible` |
| STM32 firmware | `crosspad_build platform=stm` | `crosspad_flash target=stm method=swd\|dfu`; `crosspad_trace` for live variables (the `swd-tracer` skill) |
| State of the board at a glance | `crosspad_snapshot` | `crosspad_cdc` for one command, `crosspad_ui` to drive the screen |
| Boot log, panic | `crosspad_console` | `crosspad_diagnose_crash` |
| Does it sound right? | `crosspad_stimulus` / `crosspad_capture` | `crosspad_analyze` |
| Simulator | `crosspad_check` → `crosspad_build platform=pc` → `crosspad_run isolated=true` | `crosspad_ui target=sim`, `crosspad_screenshot`, `crosspad_input`, `crosspad_stats`; `crosspad_kill port=` when done |
| A desktop CrossPad app without a build | `crosspad_apps platform=runtime action=new` | `action=install\|list\|remove` ([walkthrough](role-user.md)) |
| Unit tests (crosspad-pc) | `crosspad_test_run` | |
| Where is it in the code? | `crosspad_search_symbols`, `crosspad_docs_search` | `crosspad_symbol` (clangd), `crosspad_architecture` |
| Repos and submodules | `crosspad_repo_status`, `crosspad_repo_diff` | `crosspad_submodule_update`, `crosspad_commit` (never pushes) |
| Apps from the registry | `crosspad_apps action=list` | `action=install\|update\|remove\|sync` |
| A long job | the task it returned | `crosspad_task action=wait\|status\|cancel` |

A result's `next` names the usual follow-up call. A flash, a bootloader/DFU
request or a trace write/call is confirmed first: by a form where the client
shows one, otherwise the call answers `outcome: "confirmation_required"` and
its token goes to `crosspad_confirm`. `CANCELLED_BY_USER` is a person's no: do
not retry it.
