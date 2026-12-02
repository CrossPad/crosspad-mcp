import { describe, it, expect } from "vitest";
import { guideEntries, guideFor } from "./guide.js";
import { TOOLSETS, LEGACY_TOOLSET_OF } from "./toolsets.js";
import { tierOf } from "./policy/tiers.js";

const TOOLS = new Set([...Object.values(TOOLSETS).flat(), ...Object.keys(LEGACY_TOOLSET_OF)]);
const RECIPES = new Set(["list", "verify_change", "new_app", "install_app"]);

const named = (s: string): string[] => s.match(/\bcrosspad_[a-z_]+\b/g) ?? [];

describe("the guide table", () => {
  it("every tool it names exists, and every recipe it names is a recipe", () => {
    for (const e of guideEntries()) {
      const texts = [...e.use, ...e.avoid.map((a) => a.tool), e.do_instead ?? "", e.not_possible ?? ""];
      for (const t of texts.flatMap(named)) expect(TOOLS.has(t), `${e.id}: ${t}`).toBe(true);
      for (const a of e.avoid) expect(TOOLS.has(a.tool), `${e.id} avoid ${a.tool}`).toBe(true);
      for (const m of texts.join(" ").matchAll(/crosspad_workflow recipe=(\w+)/g)) expect(RECIPES.has(m[1]), `${e.id}: ${m[1]}`).toBe(true);
    }
  });

  it("entries have unique ids, a task, something to use or a not_possible, and a reason for every avoid", () => {
    const ids = guideEntries().map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const e of guideEntries()) {
      expect(e.task.length, e.id).toBeGreaterThan(5);
      expect(e.use.length > 0 || e.not_possible !== undefined, e.id).toBe(true);
      for (const a of e.avoid) expect(a.why.length, `${e.id} ${a.tool}`).toBeGreaterThan(20);
    }
  });

  it("the guide itself only reads (it answers from the table)", () => {
    expect(tierOf("crosspad_guide", {})).toBe("read");
  });
});

describe("phrasings reach the right first entry", () => {
  const cases: Array<[string, string]> = [
    ["I changed the firmware, check it works on the board", "verify-change"],
    ["Zbuduj firmware, wgraj na płytkę i sprawdź czy działa", "verify-change"],
    ["sprawdź czy moja zmiana działa na płytce", "verify-change"],
    ["flash the ESP firmware over OTA", "flash-esp"],
    ["Wgraj firmware na STM32 przez SWD", "flash-stm"],
    ["build the PC simulator", "build"],
    ["Create a new app called tone-demo with a pad handler", "new-app"],
    ["stwórz nową aplikację od zera", "new-app"],
    ["install the Pong app from the registry", "install-app"],
    ["zainstaluj aplikację z rejestru", "install-app"],
    ["run the smoke scenario on the hardware", "hil-test"],
    ["the board runs the old firmware after the flash, did it roll back", "trial-boot"],
    ["the bench is busy, who holds the lease", "bench-lease"],
    ["jak działa ładowanie kitów", "docs-question"],
    ["who calls PadManager::press", "code-search"],
    ["the board does not answer, no CDC", "no-answer-from-board"],
    ["the firmware keeps rebooting with a panic", "crash"],
    ["take a screenshot of the simulator", "simulator"],
    ["my app is listed but app_start cannot find it", "app-wont-start"],
    ["can I flash the firmware over BLE", "ota-over-ble"],
  ];
  it.each(cases)("%s", (phrase, id) => {
    expect(guideFor(phrase)[0]?.id).toBe(id);
  });
  it("at least twelve phrasings, some Polish", () => {
    expect(cases.length).toBeGreaterThanOrEqual(12);
    expect(cases.filter(([p]) => /[ąęłńóśźż]/i.test(p)).length).toBeGreaterThanOrEqual(3);
  });
  it("nothing matches gibberish; at most three entries come back", () => {
    expect(guideFor("qwertyuiop")).toEqual([]);
    expect(guideFor("build flash app test").length).toBeLessThanOrEqual(3);
  });
});
