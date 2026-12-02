// src/tools/guide.ts — crosspad_guide {task}: which tool or recipe a task wants, which ones it does not, and what cannot be done.
import { z } from "zod";
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/server";
import type { ToolContext } from "../tool-context.js";
import { annotationsFor, tierOf } from "../policy/tiers.js";
import { decide } from "../policy/policy.js";
import { jsonResponse, type ToolResult, ErrorSchema } from "../tool-result.js";
import { guideEntries, guideFor } from "../guide.js";

export const TOOL_NAME = "crosspad_guide";

const Entry = z.object({
  id: z.string(),
  task: z.string(),
  use: z.array(z.string()),
  avoid: z.array(z.object({ tool: z.string(), why: z.string() })),
  not_possible: z.string().optional(),
  do_instead: z.string().optional(),
});

export const O_Guide = {
  success: z.boolean(),
  entries: z.array(Entry).optional(),
  topics: z.array(z.string()).optional(),
  hint: z.string().optional(),
  ts: z.number().optional(),
  error: ErrorSchema.optional(),
};

export function registerGuideTool(_server: McpServer, ctx: ToolContext): RegisteredTool {
  return _server.registerTool(
    TOOL_NAME,
    {
      title: "Which crosspad tool for a task",
      description: "Name a task in a sentence (verify a firmware change, flash the STM32, make an app, ...) and get the tools or recipes to use, the ones to avoid and why, and what is not possible. Touches nothing. Use it when two tools look alike or a first attempt went the wrong way; with no match it lists the topics it knows.",
      inputSchema: { task: z.string().min(1).max(300).describe("What you want to do, in your own words (English or Polish).") },
      outputSchema: O_Guide,
      annotations: annotationsFor(tierOf(TOOL_NAME, {})),
    },
    async (args): Promise<ToolResult> => {
      if (decide(ctx.policy, TOOL_NAME, args as Record<string, unknown>) === "hidden") {
        return jsonResponse({ success: false, error: { code: "HIDDEN", message: `${TOOL_NAME} is hidden by policy` } });
      }
      const entries = guideFor(args.task);
      if (entries.length === 0) {
        return jsonResponse({ success: true, entries: [], topics: guideEntries().map((e) => `${e.id}: ${e.task}`), hint: "No entry fits that wording; the topics are listed. Rephrase with one of them, or call crosspad_doctor / crosspad_docs_search.", ts: Date.now() });
      }
      return jsonResponse({ success: true, entries, ts: Date.now() });
    },
  );
}
