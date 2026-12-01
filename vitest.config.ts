import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "eval/**/*.test.ts"],
    environment: "node",
    setupFiles: ["src/testing/bare-machine.ts", "src/testing/no-network.ts", "src/testing/isolate-machine.ts"],
    restoreMocks: true,
  },
});
