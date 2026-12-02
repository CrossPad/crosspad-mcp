// Vitest setup, first of the files: the suite sees what a bare CI runner sees, whatever machine it
// runs on. Without it, config.ts found the developer's own ~/GIT checkouts and tests (and the
// generated docs) depended on them. A test that wants a checkout builds a fixture of its own.
// Must stay free of imports from src/ other than docs-env.ts: config.ts reads the environment once.
import { afterAll } from "vitest";
import { enterBareEnvironment } from "../docs-env.js";

const leave = enterBareEnvironment();
afterAll(() => leave());
