export const REFUSAL: string;
export const UNSAFE_CONFIG: RegExp;
export function unsafeLocalConfig(listing: string): string[];
export interface BrokerCtx { owner: string; repoPrefix: string; sandbox: string; realpath: (p: string) => string; remoteUrl: (dir: string, remote: string) => string | null }
export interface BrokerReq { cmd: string; args: string[]; cwd: string }
export function brokerDecision(req: BrokerReq, ctx: BrokerCtx): { allow: boolean; why?: string; dir?: string };
export function brokerEnv(base: NodeJS.ProcessEnv, hardening: Record<string, string>): NodeJS.ProcessEnv;
export interface BrokerReply { status: number; stdout: string; stderr: string; refused?: string }
export function handleRequest(req: BrokerReq, ctx: BrokerCtx, io: { exec: (cmd: string, args: string[], opts: { cwd: string }) => { status: number; stdout: string; stderr: string } }): BrokerReply;
export function startBroker(o: { dir: string; ctx: BrokerCtx; io: { exec: (cmd: string, args: string[], opts: { cwd: string }) => { status: number; stdout: string; stderr: string } }; onRequest?: (req: BrokerReq | null, reply: BrokerReply) => void; pollMs?: number }): Promise<{ close: () => Promise<void> }>;
export function shimSource(cmd: string, mailbox: string, realGit: string): string;
