export const REFUSAL: string;
export interface BrokerCtx { owner: string; repoPrefix: string; sandbox: string; realpath: (p: string) => string; remoteUrl: (dir: string, remote: string) => string | null; workDir?: string; emptyConfig?: string }
export interface BrokerReq { cmd: string; args: string[]; cwd: string }
export function brokerDecision(req: BrokerReq, ctx: BrokerCtx): { allow: boolean; why?: string; kind?: string; dir?: string; url?: string; refs?: string[]; source?: string | null; dest?: string; slug?: string; push?: boolean };
export interface BrokerReply { status: number; stdout: string; stderr: string; refused?: string; exec?: boolean }
export function handleRequest(req: BrokerReq, ctx: BrokerCtx, io: { exec: (cmd: string, args: string[], opts: { cwd: string; env: Record<string, string> }) => { status: number; stdout: string; stderr: string } }): BrokerReply;
export function startBroker(o: { dir: string; ctx: BrokerCtx; io: { exec: (cmd: string, args: string[], opts: { cwd: string; env: Record<string, string> }) => { status: number; stdout: string; stderr: string } }; onRequest?: (req: BrokerReq | null, reply: BrokerReply) => void; pollMs?: number }): Promise<{ close: () => Promise<void> }>;
export function shimSource(cmd: string, mailbox: string, realGit: string): string;
