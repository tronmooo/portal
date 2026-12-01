// Shared by the live MCP checks (tests/live-mcp-*.ts): speaking MCP and OAuth
// to the deployed app (or the isolated stack) the way an outside app does.
// Every request goes through fetchWithRateLimitRetry (a gate never calls fetch).
import { fetchWithRateLimitRetry, noteSmokeVersions } from "../smoke/fixture/api";
import { UI_BASE } from "../smoke/fixture/account";
import { detail } from "./live-workflow";

export const MCP_URL = `${UI_BASE}/api/mcp`;
let rpcId = 0;
export type Res = { status: number; data: any; headers: Headers };

export async function send(url: string, init: RequestInit): Promise<Res> {
  const { response } = await fetchWithRateLimitRetry(url, init);
  // Every connection these checks use belongs to the smoke account: what a
  // write through MCP says about the account's data version is what the next
  // read through the app must be at least as new as (read-your-writes).
  if (url.startsWith(MCP_URL)) noteSmokeVersions(response.headers);
  const text = await response.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: response.status, data, headers: response.headers };
}
export const mcp = (token: string | null, method: string, params?: any, extra: { url?: string; session?: string | null; id?: number } = {}) =>
  send(extra.url ?? MCP_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json", Accept: "application/json, text/event-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(extra.session ? { "Mcp-Session-Id": extra.session } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: extra.id ?? ++rpcId, method, ...(params ? { params } : {}) }),
  });
export const callTool = (token: string, name: string, args: any = {}, extra: { session?: string | null; id?: number } = {}) =>
  mcp(token, "tools/call", { name, arguments: args }, extra);
/** A tool result's text; a response with no result throws rather than reading as empty. */
export function toolText(r: Res): string {
  const block = r.data?.result?.content?.[0];
  if (!block || typeof block.text !== "string") throw new Error(`not a tool result: ${detail(r)}`);
  return block.text;
}
export const form = (body: Record<string, string>) => ({ method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body).toString() });
export const everything = (level: string, over: Record<string, string> = {}, profiles: "all" | string[] = "all") => ({
  categories: { tasks: level, calendar: level, finance: level, assets: level, trackers: level, journal: level, documents: level, people: level, ...over },
  profiles,
});

