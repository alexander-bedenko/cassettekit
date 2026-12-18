/**
 * vitest setup file: `setupFiles: ["cassettekit/setup"]`.
 *
 * Runs before test files import anything, so SDK clients created at module
 * load still see the recording `fetch`; also enables MCP recording when the
 * MCP SDK is installed.
 */

import "./index.js";

try {
  await import("./mcp.js");
} catch (error) {
  const code = (error as { code?: string }).code;
  const missingSdk = (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") && String(error).includes("@modelcontextprotocol");
  if (!missingSdk) throw error;
}

export {};
