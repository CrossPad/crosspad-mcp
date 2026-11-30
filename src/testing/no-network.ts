// Vitest setup: the suite makes no request to anything but this machine. A call to
// `fetch` for another host is recorded and fails the test file it happened in, even
// when the code under test swallows the error (as the update check does by design).
import { afterAll } from "vitest";

const real = globalThis.fetch;
const blocked: string[] = [];

function host(input: unknown): string {
  try {
    const u = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
    return new URL(u).hostname;
  } catch {
    return "";
  }
}

globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const h = host(input);
  if (h === "127.0.0.1" || h === "localhost" || h === "[::1]" || h === "::1") return real(input, init);
  blocked.push(String(h || input));
  return Promise.reject(new Error(`network request to ${h || "?"} in a test`));
}) as typeof fetch;

afterAll(() => {
  if (blocked.length) throw new Error(`the suite reached the network: ${[...new Set(blocked)].join(", ")}`);
});
