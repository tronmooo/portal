// Makes `strictDouble` available before a test file's hoisted mocks run
// (vitest `setupFiles`): see tests/helpers/strict-double.ts.
import { strictDouble } from "./strict-double";
(globalThis as any).strictDouble = strictDouble;
