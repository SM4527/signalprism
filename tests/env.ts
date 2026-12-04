import { vi } from "vitest";
import { CONFIG_KEYS } from "@/lib/config";

/**
 * Set the config environment explicitly for one test: every variable `loadConfig` reads is stubbed, to the given
 * value or to unset, so nothing from the shell (a sourced env file, a stray DATA_MODE) can leak in.
 * Call `vi.unstubAllEnvs()` afterwards (see `useCleanEnv`).
 */
export function stubConfigEnv(values: Record<string, string> = {}): void {
  for (const k of CONFIG_KEYS) vi.stubEnv(k, undefined as unknown as string);
  for (const [k, v] of Object.entries(values)) vi.stubEnv(k, v);
}
