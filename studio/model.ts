// Optional: when the worker has a model key (the repository's
// ANTHROPIC_API_KEY secret), it can write a plan for a job that arrived
// without one, and pick the right control when a step's target is not found.
// Without a key the Studio artifact's own planner writes every plan, and an
// unfound control fails the step with the list of what was on screen.
import type { InventoryItem } from "./lib/ground";
import type { PlanStep } from "./lib/plan";

const MODEL = process.env.STUDIO_MODEL || "claude-sonnet-4-6";

export const hasModel = () => !!process.env.ANTHROPIC_API_KEY;

async function ask(system: string, user: string, maxTokens = 1500): Promise<string> {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": process.env.ANTHROPIC_API_KEY!, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, max_tokens: maxTokens, system, messages: [{ role: "user", content: user }] }),
  });
  const j: any = await r.json();
  if (!r.ok) throw new Error(`model ${r.status}: ${JSON.stringify(j).slice(0, 200)}`);
  return (j.content || []).map((b: any) => b.text || "").join("");
}

export function extractJson(text: string): any {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced ? fenced[1] : text;
  const a = body.indexOf("{"), b = body.lastIndexOf("}");
  if (a < 0 || b <= a) throw new Error("no JSON object in the answer");
  return JSON.parse(body.slice(a, b + 1));
}

export async function repairPick(step: PlanStep, visible: InventoryItem[]): Promise<number | null> {
  const list = visible.map((v) => `${v.idx}\t${v.role}\t${v.name}${v.placeholder ? `\t[placeholder: ${v.placeholder}]` : ""}${v.testId ? `\t#${v.testId}` : ""}`).join("\n");
  const text = await ask(
    "You map one step of a software tutorial to the on-screen control it means. Answer only JSON: {\"idx\": <number or null>}. Answer null unless one control clearly is the one meant.",
    `Step: ${step.action} — "${step.narration}". Target as planned: ${JSON.stringify(step.target)}${step.value ? `. Value: ${step.value}` : ""}.\n\nVisible controls (idx, role, name):\n${list}`,
    200,
  );
  const j = extractJson(text);
  return typeof j.idx === "number" ? j.idx : null;
}

export async function planWithModel(prompt: string, uiMap: unknown, schema: string): Promise<unknown> {
  const text = await ask(
    `You plan screen-recorded tutorials of the Portol web app. Only use controls listed in the UI map. ${schema}`,
    `Request: ${prompt}\n\nUI map (route → visible controls):\n${JSON.stringify(uiMap).slice(0, 60000)}`,
    4000,
  );
  return extractJson(text);
}
