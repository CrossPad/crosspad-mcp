// Where a person driving the server by hand can read about a tool or a release (spec §19).
// Links are built from fixed prefixes and checked names only, so no argument or
// path can reach a URL.

export const DOCS_TOOLS_URL = "https://crosspad.app/docs/reference/mcp-tools/";
/** Key under a tool's and a result's `_meta` that holds the link. */
export const DOCS_META_KEY = "crosspad.app/docs";

const RELEASES_URL = "https://github.com/CrossPad/crosspad-mcp/releases";
const TOOL_NAME = /^crosspad_[a-z0-9_]+$/;
const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/;

/** The reference entry of a tool; the page itself for a name that is not a tool name. */
export function toolDocsUrl(tool: string): string {
  return TOOL_NAME.test(tool) ? `${DOCS_TOOLS_URL}#${tool}` : DOCS_TOOLS_URL;
}

/** The release notes of a version; the releases page for anything that is not a plain version. */
export function releaseNotesUrl(version: string): string {
  return VERSION.test(version) ? `${RELEASES_URL}/tag/v${version}` : RELEASES_URL;
}
