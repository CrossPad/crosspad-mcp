export type Hil = (args: string[]) => any;
export const EVAL_HOLDER: string;
export function makeHil(cli: string): Hil;
export interface BoardState { app_sha: string | null; fw_slots: string[]; running_slot: string | null; kit: string | null; route: string; usb_mode: string | null }
export function readBoardState(hil: Hil): BoardState;
export function diffBoardState(before: BoardState, after: BoardState, opts?: { otherSlotMayDiffer?: boolean }): { fatal: string[]; soft: string[] };
export function preflightProblems(status: any, devices: any): string[];
export function currentHolder(hil: Hil): string | null;
export function releaseLeftLease(hil: Hil, holderBefore: string | null): string | null;
export function claim(hil: Hil, purpose: string): void;
export function release(hil: Hil, left: string): any;
export function boardAnswers(hil: Hil): boolean;
export function routeRestoreCalls(beforeJson: string, nowJson: string): string[][];
