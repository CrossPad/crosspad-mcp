export const STRIP: (name: string) => string;
export const DENIED_RE: RegExp;
export function describeResult(block: { content?: unknown; is_error?: boolean }, tool: string): { is_error?: boolean; denied?: boolean; refused?: boolean; setup_failure?: boolean; error_code?: string; found_crosspad?: boolean; result_text?: string };
export interface ParsedStream {
  calls: { tool: string; input: Record<string, unknown>; is_error?: boolean; denied?: boolean; refused?: boolean; setup_failure?: boolean; error_code?: string; found_crosspad?: boolean; result_text?: string }[];
  cost: number;
  turns: number;
  sawResult: boolean;
  subtype: string;
  errors: string[];
  usage: Usage | null;
  /** The final answer text (the last assistant text when the session has no result text). */
  answer: string;
}
export function parseStream(stdout: string): ParsedStream;
export function isInfraError(p: { sawResult: boolean; subtype: string }, spawnErrors: string[]): boolean;
export function selectTasks<T extends { id: string; area?: string }>(tasks: T[], sel?: { task?: string; area?: string }): { picked: T[]; unknown: string[] };
export function sessionCwd(task: { repo?: string }, workspace: string, emptyDir: string): string;
export const sha256: (buf: string | Uint8Array) => string;
export const sha256File: (f: string) => string;
export function claudeMdFor(task: { repo?: string }, workspace: string, mode: string | undefined, overrides?: Record<string, string>): string | null;
export const dateStamp: (d?: Date) => string;
export function resultsPath(dir: string, label: string | undefined, date?: string): string;

export interface Usage { input: number; output: number; cache_read: number; cache_creation: number }
export function usageOf(u: unknown): Usage | null;
