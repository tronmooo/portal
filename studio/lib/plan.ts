// A tutorial plan: what the Studio artifact's planner asks the worker to do on
// the real app. It is a DESCRIPTION, never code: every step is one of the
// approved actions below, aimed at an element by what a person sees (its
// role and name, label, placeholder, text or test id). Anything else in a
// plan is dropped by normalizePlan, never coerced into something runnable.

export const STEP_ACTIONS = ["goto", "click", "fill", "press", "select", "hover", "scroll", "wait", "verify"] as const;
export type StepAction = (typeof STEP_ACTIONS)[number];

export const TARGET_ROLES = [
  "button", "link", "textbox", "combobox", "checkbox", "radio", "tab", "menuitem", "option", "switch",
  "heading", "listitem", "row", "cell", "dialog", "searchbox", "spinbutton", "slider",
] as const;

export interface StepTarget {
  role?: (typeof TARGET_ROLES)[number];
  name?: string;
  text?: string;
  label?: string;
  placeholder?: string;
  testId?: string;
  /** 0-based: which match when several are visible. */
  nth?: number;
}

export interface PlanStep {
  action: StepAction;
  narration: string;
  target?: StepTarget;
  /** fill: the text typed; select: the option. */
  value?: string;
  /** goto: an in-app route ("/tasks"). */
  route?: string;
  /** press: a key ("Enter"). */
  key?: string;
  /** verify / wait: text that must be visible afterwards. */
  expectText?: string;
  /** scroll: pixels down (negative = up). */
  amount?: number;
}

export interface PlanVerify {
  route?: string;
  expectText: string[];
  narration?: string;
}

export interface TutorialPlan {
  title: string;
  summary: string;
  intro: string;
  outro: string;
  startRoute: string;
  surface: "desktop" | "phone";
  steps: PlanStep[];
  verify?: PlanVerify;
}

export const PLAN_LIMITS = { steps: 30, narration: 420, text: 200, title: 90, summary: 300, verifyTexts: 6 } as const;

const KEYS = new Set([
  "Enter", "Escape", "Tab", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
  "Home", "End", "PageUp", "PageDown", "Space",
]);

function str(v: unknown, max: number): string | undefined {
  if (typeof v !== "string") return undefined;
  // Control characters out, whitespace folded: plan text is shown and spoken.
  const s = v.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim();
  return s ? s.slice(0, max) : undefined;
}

/** An in-app route: starts with "/", no scheme, no host, no "..". */
export function cleanRoute(v: unknown): string | undefined {
  const s = str(v, 200);
  if (!s) return undefined;
  const r = s.startsWith("#") ? s.slice(1) : s;
  if (!r.startsWith("/") || r.startsWith("//") || /[\s\\]|\.\.|:/.test(r.split("?")[0])) return undefined;
  return r;
}

function cleanTarget(v: unknown): StepTarget | undefined {
  if (!v || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  const t: StepTarget = {};
  if (typeof o.role === "string" && (TARGET_ROLES as readonly string[]).includes(o.role)) t.role = o.role as StepTarget["role"];
  for (const k of ["name", "text", "label", "placeholder", "testId"] as const) {
    const s = str(o[k], PLAN_LIMITS.text);
    if (s) t[k] = s;
  }
  if (typeof o.nth === "number" && Number.isInteger(o.nth) && o.nth >= 0 && o.nth < 50) t.nth = o.nth;
  return t.name || t.text || t.label || t.placeholder || t.testId ? t : undefined;
}

export class PlanError extends Error {}

/** Validates a plan from any source. Drops what it cannot use; throws only
 * when nothing runnable is left. */
export function normalizePlan(input: unknown, fallbackTitle = "Portol tutorial"): TutorialPlan {
  const o = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const steps: PlanStep[] = [];
  const raw = Array.isArray(o.steps) ? o.steps : [];
  for (const s of raw) {
    if (steps.length >= PLAN_LIMITS.steps) break;
    if (!s || typeof s !== "object") continue;
    const so = s as Record<string, unknown>;
    const action = so.action;
    if (typeof action !== "string" || !(STEP_ACTIONS as readonly string[]).includes(action)) continue;
    const step: PlanStep = { action: action as StepAction, narration: str(so.narration, PLAN_LIMITS.narration) ?? "" };
    const target = cleanTarget(so.target);
    if (target) step.target = target;
    const value = typeof so.value === "string" ? so.value.slice(0, 500) : undefined;
    if (value !== undefined) step.value = value;
    const expect = str(so.expectText, PLAN_LIMITS.text);
    if (expect) step.expectText = expect;
    switch (step.action) {
      case "goto": {
        const route = cleanRoute(so.route);
        if (!route) continue;
        step.route = route;
        break;
      }
      case "click": case "hover":
        if (!step.target) continue;
        break;
      case "fill": case "select":
        if (!step.target || step.value === undefined) continue;
        break;
      case "press": {
        const key = typeof so.key === "string" ? so.key : "";
        if (!KEYS.has(key)) continue;
        step.key = key;
        break;
      }
      case "scroll": {
        const n = typeof so.amount === "number" && Number.isFinite(so.amount) ? Math.round(so.amount) : 400;
        step.amount = Math.max(-3000, Math.min(3000, n));
        break;
      }
      case "wait": case "verify":
        if (!step.expectText && !step.target) continue;
        break;
    }
    steps.push(step);
  }
  if (!steps.length) throw new PlanError("the plan has no runnable steps");

  let verify: PlanVerify | undefined;
  if (o.verify && typeof o.verify === "object") {
    const vo = o.verify as Record<string, unknown>;
    const texts = (Array.isArray(vo.expectText) ? vo.expectText : [vo.expectText])
      .map((t) => str(t, PLAN_LIMITS.text)).filter((t): t is string => !!t).slice(0, PLAN_LIMITS.verifyTexts);
    if (texts.length) verify = { expectText: texts, route: cleanRoute(vo.route), narration: str(vo.narration, PLAN_LIMITS.narration) };
  }

  const title = str(o.title, PLAN_LIMITS.title) ?? fallbackTitle;
  return {
    title,
    summary: str(o.summary, PLAN_LIMITS.summary) ?? "",
    intro: str(o.intro, PLAN_LIMITS.narration) ?? `In this tutorial: ${title}.`,
    outro: str(o.outro, PLAN_LIMITS.narration) ?? "That's it. Everything you saw was saved and checked after a reload.",
    startRoute: cleanRoute(o.startRoute) ?? "/dashboard",
    surface: o.surface === "phone" ? "phone" : "desktop",
    steps,
    verify,
  };
}

/** How a step's target reads in a log line or an on-screen label. */
export function describeTarget(t?: StepTarget): string {
  if (!t) return "";
  const what = t.name ?? t.label ?? t.placeholder ?? t.text ?? t.testId ?? "";
  return t.role ? `${t.role} "${what}"` : `"${what}"`;
}

/** The short label drawn beside a highlighted control ("Click Add task"). */
export function actionLabel(step: PlanStep): string {
  const what = step.target ? (step.target.name ?? step.target.label ?? step.target.placeholder ?? step.target.text ?? "") : "";
  switch (step.action) {
    case "click": return what ? `Click “${what}”` : "Click";
    case "fill": return what ? `Type in “${what}”` : "Type";
    case "select": return `Choose “${step.value ?? ""}”`;
    case "press": return `Press ${step.key}`;
    case "hover": return what ? `Point at “${what}”` : "";
    default: return "";
  }
}
