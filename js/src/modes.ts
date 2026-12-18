export const ENV_VAR = "CASSETTEKIT_RECORD_MODE";

/**
 * - `once` (default): record if the cassette file is missing, otherwise replay only.
 * - `none` (default when `CI` is set): replay only, never touch the network.
 * - `new_episodes`: replay what matches, record what does not, keep everything.
 * - `update`: replay what matches, record what does not, drop recordings no
 *   longer used. Use it after changing a prompt or a tool.
 * - `all`: ignore recordings, call the real APIs, overwrite the cassette.
 */
export type RecordMode = "once" | "none" | "new_episodes" | "update" | "all";

export const RECORD_MODES: readonly RecordMode[] = ["once", "none", "new_episodes", "update", "all"];

export function parseMode(value: string): RecordMode {
  const mode = value.trim().toLowerCase();
  if (!(RECORD_MODES as readonly string[]).includes(mode)) {
    throw new Error(`cassettekit: unknown record mode "${value}"; use one of ${RECORD_MODES.join(", ")}`);
  }
  return mode as RecordMode;
}

function truthy(value: string | undefined): boolean {
  return !!value && !["0", "false", "no", ""].includes(value.trim().toLowerCase());
}

/** CASSETTEKIT_RECORD_MODE > value in code > `none` when CI is set > `once`. */
export function resolveMode(explicit?: RecordMode): RecordMode {
  const env = process.env[ENV_VAR];
  if (env) return parseMode(env);
  if (explicit) return parseMode(explicit);
  if (truthy(process.env.CI)) return "none";
  return "once";
}
