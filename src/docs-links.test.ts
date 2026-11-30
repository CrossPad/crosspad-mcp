import { describe, expect, it } from "vitest";
import { DOCS_META_KEY, DOCS_TOOLS_URL, releaseNotesUrl, toolDocsUrl } from "./docs-links.js";

describe("docs links", () => {
  it("the constants are the published values", () => {
    expect(DOCS_TOOLS_URL).toBe("https://crosspad.app/docs/reference/mcp-tools/");
    expect(DOCS_META_KEY).toBe("crosspad.app/docs");
  });
  it("a tool's link is the reference page with the tool's name as the fragment", () => {
    expect(toolDocsUrl("crosspad_flash")).toBe("https://crosspad.app/docs/reference/mcp-tools/#crosspad_flash");
  });
  it("a name that is not a tool name gets the page, never a fragment", () => {
    for (const bad of ["x#y", "crosspad_a b", "", "crosspad_", "CROSSPAD_flash", "crosspad_x\n"]) {
      expect(toolDocsUrl(bad), JSON.stringify(bad)).toBe(DOCS_TOOLS_URL);
    }
  });
  it("release notes link to the tag of a plain version", () => {
    expect(releaseNotesUrl("11.0.1")).toBe("https://github.com/CrossPad/crosspad-mcp/releases/tag/v11.0.1");
    expect(releaseNotesUrl("11.1.0-rc.1")).toBe("https://github.com/CrossPad/crosspad-mcp/releases/tag/v11.1.0-rc.1");
  });
  it("anything else is the releases page", () => {
    for (const bad of ["11.0.1; rm", "../x", "", "11.0", "v11.0.1", "11.0.1\n"]) {
      expect(releaseNotesUrl(bad), JSON.stringify(bad)).toBe("https://github.com/CrossPad/crosspad-mcp/releases");
    }
  });
});
