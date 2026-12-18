/** cassettekit: record and replay LLM, MCP and tool calls for agent tests. */

import { installFetch } from "./fetch.js";

export {
  Cassette,
  CassetteMismatchError,
  cassette,
  configureCassettes,
  currentCassette,
  type CassetteOptions,
  type Interaction,
} from "./cassette.js";
export { installFetch, uninstallFetch } from "./fetch.js";
export type { MatchField } from "./matching.js";
export { ENV_VAR, type RecordMode } from "./modes.js";
export { RecordedToolError, tool, type ToolOptions } from "./tools.js";

installFetch();
