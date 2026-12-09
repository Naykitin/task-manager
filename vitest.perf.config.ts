// Performance measurements (not part of `npm test`): `npx vitest run -c vitest.perf.config.ts`.
// Same workerd + D1 setup as the tests, on a large seeded account; prints D1 rows read
// per request (test/perf/*.perf.ts).
import { mergeConfig } from "vitest/config";
import base from "./vitest.config.ts";

const config = mergeConfig(base, { test: { testTimeout: 600_000, hookTimeout: 600_000 } });
config.test!.include = ["test/perf/**/*.perf.ts"];
export default config;
