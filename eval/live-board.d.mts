export const BOARD_TOOLS: string[];
export const DEFAULT_HIL_ALLOW: string[];
export const CDC_REFUSED_PREFIXES: string[];
export function boardDecision(tool: string, input: Record<string, unknown> | undefined, tier: string, hilAllow?: string[], ctx?: { claimedHolder?: string | null }): { allow: boolean; why?: string; claimHolder?: string };
