/**
 * MCP tool: capture a screenshot from the running CrossPad simulator.
 * The simulator encodes the PNG and sends it in the reply; this server writes
 * the file. The simulator is never given a path: its control port is open to
 * every local user.
 */

import { sendRemoteCommand, isSimulatorRunning } from "../utils/remote-client.js";
import { cropPng } from "../utils/png.js";
import fs from "fs";
import path from "path";
import { z } from "zod";
import { simWorkDir } from "../config.js";

/** What to capture: the whole window, or only the LCD panel. */
export type ScreenshotRegion = "full" | "lcd";

/** The panel's place in a full-window capture, in capture pixels. */
export interface LcdGeometry {
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
}

const LcdGeometrySchema = z.object({
  lcd_origin: z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]),
  lcd_size: z.tuple([z.number().int().positive(), z.number().int().positive()]),
  scale: z.number().positive(),
});

/**
 * Where the reply says the panel is. There is no fallback: the window's size and
 * layout vary (device window scaled or not, --lcd, --fullscreen, --hires).
 */
export function lcdGeometryOf(resp: Record<string, unknown>): LcdGeometry | null {
  const g = LcdGeometrySchema.safeParse(resp);
  if (!g.success) return null;
  return {
    x: g.data.lcd_origin[0],
    y: g.data.lcd_origin[1],
    width: g.data.lcd_size[0],
    height: g.data.lcd_size[1],
    scale: g.data.scale,
  };
}

/** Cut the LCD panel out of a full-window capture. */
function cropToLcd(png: Buffer, g: LcdGeometry): Buffer {
  return cropPng(png, g.x, g.y, g.width, g.height);
}

// Validate the simulator's screenshot response — sim is in-process C++ but
// could ship malformed data after a crash. Better an error than NaN width.
const ScreenshotResponseSchema = z.object({
  ok: z.literal(true),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  data: z.string().min(1),
});

export interface ScreenshotResult {
  success: boolean;
  width?: number;
  height?: number;
  format?: string;
  file_path?: string;
  data_base64?: string;
  size?: number;
  region?: ScreenshotRegion;
  /** Where the panel's top-left pixel is in the returned image ([0, 0] for region "lcd"). */
  lcd_origin?: [number, number];
  /** Capture pixels per display pixel (the SDL window zoom). */
  scale?: number;
  error?: string;
}

/**
 * <crosspad-pc>/screenshots/<name> (a temp dir without a checkout). Both kinds of separator count, whatever the
 * host, and a name that is not a plain one gets the generated name instead.
 */
function screenshotPath(filename: string | undefined): string {
  const base = path.posix.basename((filename ?? "").replace(/\\/g, "/"));
  const named = /\.png$/i.test(base) ? base : `${base}.png`;
  const name = base && /^(?!\.)[\w.-]+\.png$/i.test(named) ? named : `screenshot_${Date.now()}.png`;
  const dir = path.resolve(simWorkDir(), "screenshots");
  const file = path.resolve(dir, name);
  if (path.dirname(file) !== dir) throw new Error(`screenshot name leaves ${dir}`);
  fs.mkdirSync(dir, { recursive: true });
  return file;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Take a screenshot of the simulator window.
 * @param save_to_file If true, write the PNG under screenshots/ and return its path.
 * @param filename     Custom filename (default: screenshot_<timestamp>.png)
 * @param region       "full" = whole window; "lcd" = the panel only.
 */
export async function crosspadScreenshot(
  saveToFile: boolean = true,
  filename?: string,
  region: ScreenshotRegion = "full",
  port?: number
): Promise<ScreenshotResult> {
  if (!(await isSimulatorRunning(port))) {
    return {
      success: false,
      error: "Simulator is not running. Use crosspad_run to start it.",
    };
  }

  try {
    const resp = await sendRemoteCommand({ cmd: "screenshot" }, { port });
    if (!resp.ok) {
      return { success: false, error: (resp.error as string) || "Screenshot failed" };
    }
    const parsed = ScreenshotResponseSchema.safeParse(resp);
    if (!parsed.success) {
      return { success: false, error: `Simulator returned malformed screenshot response: ${parsed.error.message}` };
    }

    const geometry = lcdGeometryOf(resp as Record<string, unknown>);
    let { width, height } = parsed.data;
    let png: Buffer = Buffer.from(parsed.data.data, "base64");
    // Whoever answers on the port chose these bytes: only a PNG goes further.
    if (!png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
      return { success: false, error: "Simulator returned malformed screenshot response: the data is not a PNG" };
    }
    let origin: [number, number] | undefined = geometry ? [geometry.x, geometry.y] : undefined;
    if (region === "lcd") {
      if (!geometry) {
        return { success: false, error: "This simulator does not say where its LCD is in the picture; rebuild crosspad-pc, or use region='full'." };
      }
      try {
        png = cropToLcd(png, geometry);
      } catch (e: any) {
        return { success: false, error: `Could not crop the LCD out of the capture: ${e.message}` };
      }
      ({ width, height } = geometry);
      origin = [0, 0];
    }

    const result: ScreenshotResult = { success: true, width, height, format: "png", region, lcd_origin: origin, scale: geometry?.scale };
    if (!saveToFile) return { ...result, data_base64: png.toString("base64") };
    const filePath = screenshotPath(filename);
    fs.writeFileSync(filePath, png);
    return { ...result, file_path: filePath, size: png.length };
  } catch (err: any) {
    return {
      success: false,
      error: err.message,
    };
  }
}
