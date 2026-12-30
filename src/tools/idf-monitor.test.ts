import { describe, it, expect } from "vitest";
import { buildSerialReaderScript } from "./idf-monitor.js";

describe("buildSerialReaderScript", () => {
  it("writes DTR after every RTS change: Windows sends the RTS change only then", () => {
    const lines = buildSerialReaderScript("COM63", 5, true).split("\n");
    const rts = lines.flatMap((l, i) => (l.startsWith("ser.rts = ") ? [i] : []));
    expect(rts).toHaveLength(2);
    for (const i of rts) expect(lines[i + 1]).toBe("ser.dtr = ser.dtr");
  });

  it("leaves the control lines alone without reset_to_boot", () => {
    expect(buildSerialReaderScript("COM63", 5)).not.toMatch(/ser\.(rts|dtr)/);
  });
});
