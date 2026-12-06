// The registry's inputs that need the server's modules: the chat tools and
// the MCP catalog built from them. Kept apart so registry.ts stays a reader.
import { TOOL_DEFINITIONS, READ_ONLY_TOOLS } from "../../server/ai-engine";
import { buildMcpCatalog, FIND_TOOLS, RUN_TOOL } from "../../server/mcp-server";
import { buildRegistry, type Registry } from "./registry";

export function loadRegistry(): Registry {
  const toolNames: string[] = (TOOL_DEFINITIONS as any[]).map((t) => t.name);
  const mcpTools = buildMcpCatalog(TOOL_DEFINITIONS as any, READ_ONLY_TOOLS).map((t) => ({ name: t.name, chatTool: t.chatTool, readOnly: t.readOnly }));
  // The two catalog tools every connection sees beside the chat tools.
  mcpTools.push({ name: FIND_TOOLS, chatTool: null, readOnly: true }, { name: RUN_TOOL, chatTool: null, readOnly: false });
  return buildRegistry({ toolNames, mcpTools });
}
