// client/src/components/document-review/SuggestedActionsPanel.tsx
//
// The right-hand panel of the document review: what this document will
// CHANGE in Portol, grouped by the module that receives it.
//
// Owner's design, 2026-12-01 (a receipt under review): one card per module —
// "Add Expense" open, ticked, with Amount / Merchant / Date / Category and
// "Include itemized purchases"; "Add to Calendar" and "Create or Update
// Tracker" closed and unticked; then Clear All Selections, Save Selected
// Actions and Save Document Only. "Each suggested action must display: the
// destination module, whether it creates, updates, appends to or links an
// existing record, the relevant grouped information, the associated profile,
// editable values and categories, existing record matches and selection
// controls."
//
// It owns no decision. Every card is drawn from the plan
// (shared/extraction-actions + shared/document-purpose); every edit patches
// the action's payload, which is exactly what the confirm route executes —
// what is on the card is what saves. Opening a card writes nothing (Rule 3).

import { useMemo, useState } from "react";
import {
  Receipt, Wallet, Landmark, TrendingUp, CalendarDays, ListTodo, UserRound,
  HeartPulse, StickyNote, Link2, Sparkles, ChevronDown, ChevronUp, Info,
  Trash2, Check, Loader2, AlertTriangle, Plus,
} from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CommitDateInput } from "@/components/CommitDateInput";
import { cn } from "@/lib/utils";
import { formatMoneyCents } from "@/lib/format";
import { EXPENSE_CATEGORIES } from "@shared/category-canon";
import { ACTION_KIND_LABEL, classifyActionKind } from "@shared/action-kinds";
import type { ExtractionItem } from "@shared/extraction-destinations";
import type { ProposedAction } from "@shared/extraction-actions";
import type { PurposeReading } from "@shared/document-purpose";
import { ActionEffects } from "@/components/chat/ExtractionReview/ActionEffects";

// ─── Modules ─────────────────────────────────────────────────────────────────

export type ActionModule =
  | "finance" | "income" | "liabilities" | "profile" | "health" | "trackers"
  | "calendar" | "tasks" | "notes" | "documents" | "other";

const MODULE_ORDER: ActionModule[] = [
  "finance", "income", "liabilities", "profile", "health", "calendar",
  "trackers", "tasks", "notes", "documents", "other",
];

const MODULE_META: Record<ActionModule, { title: string; blurb: string; icon: typeof Receipt; accent: string }> = {
  finance: { title: "Finances", blurb: "Record what was spent.", icon: Wallet, accent: "152 60% 45%" },
  income: { title: "Record Income", blurb: "Record money that came in.", icon: Wallet, accent: "152 60% 45%" },
  liabilities: { title: "Bills & Liabilities", blurb: "Update a bill, loan or payment you already track.", icon: Landmark, accent: "28 90% 55%" },
  profile: { title: "Update Profile", blurb: "Save details onto a record you already have.", icon: UserRound, accent: "212 90% 60%" },
  health: { title: "Health & Medications", blurb: "Add to health records.", icon: HeartPulse, accent: "350 80% 62%" },
  trackers: { title: "Create or Update Tracker", blurb: "Append or create a tracker if the document contains trackable measurements.", icon: TrendingUp, accent: "160 70% 45%" },
  calendar: { title: "Add to Calendar", blurb: "Create an event if the document contains schedulable date details.", icon: CalendarDays, accent: "262 80% 68%" },
  tasks: { title: "Tasks & Reminders", blurb: "Something to do because of this document.", icon: ListTodo, accent: "45 95% 55%" },
  notes: { title: "Save a Note", blurb: "Keep written details as a note.", icon: StickyNote, accent: "200 80% 60%" },
  documents: { title: "Links & Filing", blurb: "Where this document is filed and what it is linked to.", icon: Link2, accent: "28 90% 58%" },
  other: { title: "Other", blurb: "Understood, with nowhere to save it.", icon: Sparkles, accent: "220 10% 60%" },
};

/** Which module receives an action. One rule for the panel and its tests. */
export function moduleOfAction(a: Pick<ProposedAction, "destination" | "payload">): ActionModule {
  switch (a.destination) {
    case "expense": return "finance";
    case "income": return "income";
    case "obligation": case "liability_payment": return "liabilities";
    case "profile": case "entity_field": case "entity_record": case "structured_append": return "profile";
    case "allergy": case "medication": case "medical_history": return "health";
    case "tracker": case "profile_tracker": return "trackers";
    case "calendar": return "calendar";
    case "task": case "habit": return "tasks";
    case "note": case "journal": return "notes";
    case "relationship_link": case "document_attach": return "documents";
    default: return typeof a.payload?.amount === "number" ? "finance" : "other";
  }
}

const OP_WORD: Record<string, string> = {
  CREATE: "Creates", UPDATE: "Updates", APPEND: "Appends to", LINK: "Links existing",
  MERGE: "Merges into", RECORD: "Records", NO_ACTION: "Keeps",
};


const isTransaction = (a: ProposedAction) =>
  a.payload?.transaction === true && (a.destination === "expense" || a.destination === "income");

/** A transaction card whose amount the person cleared or mistyped. */
export function hasInvalidEdits(actions: readonly ProposedAction[]): boolean {
  return actions.some((a) => a.selected && a.payload?._amountInvalid === true);
}

export interface ProfileOption { id: string; name: string; type?: string }

// ─── Panel ───────────────────────────────────────────────────────────────────

export function SuggestedActionsPanel({
  actions,
  items,
  purpose,
  profiles,
  documentId,
  saving,
  onToggle,
  onSetSelected,
  onPatch,
  onAdd,
  onSaveSelected,
  onSaveDocumentOnly,
  emptyReason,
}: {
  emptyReason?: string;
  actions: ProposedAction[];
  items: ExtractionItem[];
  purpose?: PurposeReading;
  profiles: ProfileOption[];
  documentId: string;
  saving: boolean;
  onToggle: (id: string) => void;
  onSetSelected: (ids: string[], selected: boolean) => void;
  onPatch: (id: string, patch: (a: ProposedAction) => ProposedAction) => void;
  onAdd: (a: ProposedAction) => void;
  onSaveSelected: () => void;
  onSaveDocumentOnly: () => void;
}) {
  const visible = useMemo(
    () => actions.filter((a) => a.operation !== "NO_ACTION"),
    [actions],
  );
  const byModule = useMemo(() => {
    const m = new Map<ActionModule, ProposedAction[]>();
    for (const a of visible) {
      const k = moduleOfAction(a);
      m.set(k, [...(m.get(k) ?? []), a]);
    }
    return m;
  }, [visible]);

  // Modules this kind of document can feed that have nothing proposed yet:
  // offered closed and unticked, so the person can add one by hand. Only the
  // ones the purpose names — a receipt is not offered a medication.
  const dateRows = useMemo(() => items.filter((i) => /^\d{4}-\d{2}-\d{2}/.test(String(i.date || i.value || ""))), [items]);
  const numberRows = useMemo(
    () => items.filter((i) => isFinite(Number(String(i.value ?? "").replace(/[$,%\s]/g, ""))) && String(i.value ?? "").trim() !== ""),
    [items],
  );
  const offered: ActionModule[] = [];
  const wants = new Set(purpose?.modules ?? ["calendar", "trackers"]);
  if (!byModule.has("calendar") && wants.has("calendar") && dateRows.length > 0) offered.push("calendar");
  if (!byModule.has("trackers") && wants.has("trackers") && numberRows.length > 0) offered.push("trackers");

  const modules = MODULE_ORDER.filter((m) => byModule.has(m) || offered.includes(m));
  const selectedCount = visible.filter((a) => a.selected && a.savable).length;
  const invalid = hasInvalidEdits(visible);

  return (
    <div className="bubble p-4 space-y-3" data-testid="review-suggested-actions">
      <div className="flex items-start gap-3">
        <Sparkles className="h-5 w-5 shrink-0 mt-0.5" style={{ color: "hsl(262 80% 72%)" }} aria-hidden="true" />
        <div className="min-w-0">
          <h3 className="text-base font-semibold leading-tight">
            Suggested Actions <span className="text-xs font-medium text-muted-foreground tabular-nums">({visible.length})</span>
          </h3>
          <p className="text-[11px] text-muted-foreground leading-snug mt-1">
            Create records elsewhere using the extracted data. These actions are only needed if you want to
            add an expense, calendar event, tracker update or other record.
          </p>
        </div>
      </div>

      {modules.length === 0 && (
        <p className="text-xs text-muted-foreground leading-snug" data-testid="review-actions-empty">
          {emptyReason || "Nothing else to do — every value is saved with the document."}
        </p>
      )}

      {modules.map((m) => (
        <ModuleCard
          key={m}
          module={m}
          actions={byModule.get(m) ?? []}
          purpose={purpose}
          profiles={profiles}
          items={m === "calendar" ? dateRows : m === "trackers" ? numberRows : items}
          documentId={documentId}
          onToggle={onToggle}
          onSetSelected={onSetSelected}
          onPatch={onPatch}
          onAdd={onAdd}
        />
      ))}

      <div className="space-y-2 pt-1">
        <Button
          variant="outline"
          className="w-full h-9 text-xs gap-2"
          onClick={() => onSetSelected(visible.map((a) => a.id), false)}
          disabled={saving || selectedCount === 0}
          data-testid="btn-clear-selections"
        >
          <Trash2 className="h-3.5 w-3.5" /> Clear All Selections
        </Button>
        <Button
          className="w-full h-10 text-sm gap-2 text-white border-0"
          style={{ background: "linear-gradient(90deg, hsl(200 95% 52%), hsl(272 85% 62%))" }}
          onClick={onSaveSelected}
          disabled={saving || invalid}
          data-testid="btn-save-selected"
        >
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
          {selectedCount > 0 ? `Save Selected Actions (${selectedCount})` : "Save Selected Actions"}
        </Button>
        {invalid && (
          <p className="text-[11px]" style={{ color: "hsl(0 80% 65%)" }} data-testid="review-invalid-edits">
            Fix the highlighted amount before saving.
          </p>
        )}
        <Button
          variant="outline"
          className="w-full h-9 text-xs"
          onClick={onSaveDocumentOnly}
          disabled={saving}
          data-testid="btn-save-document-only"
        >
          Save Document Only
        </Button>
      </div>
    </div>
  );
}

// ─── One module ──────────────────────────────────────────────────────────────

function ModuleCard({
  module, actions, purpose, profiles, items, documentId,
  onToggle, onSetSelected, onPatch, onAdd,
}: {
  module: ActionModule;
  actions: ProposedAction[];
  purpose?: PurposeReading;
  profiles: ProfileOption[];
  items: ExtractionItem[];
  documentId: string;
  onToggle: (id: string) => void;
  onSetSelected: (ids: string[], selected: boolean) => void;
  onPatch: (id: string, patch: (a: ProposedAction) => ProposedAction) => void;
  onAdd: (a: ProposedAction) => void;
}) {
  const txn = actions.find(isTransaction);
  const meta = MODULE_META[module];
  const savable = actions.filter((a) => a.savable);
  const allOn = savable.length > 0 && savable.every((a) => a.selected);
  const someOn = savable.some((a) => a.selected);
  // A card with something ticked opens; the rest wait to be opened.
  const [open, setOpen] = useState(someOn || Boolean(txn));
  const title = txn
    ? txn.operation === "LINK" ? "Link Existing Expense"
      : txn.destination === "income" ? "Record Income" : "Add Expense"
    : meta.title;
  const blurb = actions.length === 0 ? meta.blurb
    : txn ? undefined
    : actions.length === 1 ? actions[0].title
    : `${actions.length} suggestions · ${actions.filter((a) => a.selected).length} selected`;
  const Icon = txn?.destination === "expense" ? Receipt : meta.icon;

  return (
    <div
      className={cn(
        "rounded-xl border transition-colors",
        someOn ? "border-[hsl(200_95%_55%/0.55)] bg-[hsl(200_95%_55%/0.06)]" : "border-border bg-muted/10",
      )}
      data-testid={`module-card-${module}`}
    >
      <div className="flex items-center gap-3 px-3 py-2.5">
        <Checkbox
          checked={allOn ? true : someOn ? "indeterminate" : false}
          disabled={savable.length === 0}
          onCheckedChange={() => {
            if (savable.length === 0) { setOpen(true); return; }
            onSetSelected(savable.map((a) => a.id), !allOn);
            if (!allOn) setOpen(true);
          }}
          className="h-4 w-4 shrink-0"
          aria-label={`Select ${title}`}
          data-testid={`module-check-${module}`}
        />
        <span
          className="flex h-9 w-9 items-center justify-center rounded-full shrink-0"
          style={{ background: `hsl(${meta.accent} / 0.16)`, color: `hsl(${meta.accent})` }}
          aria-hidden="true"
        >
          <Icon className="h-4 w-4" />
        </span>
        <button
          type="button"
          className="min-w-0 flex-1 text-left"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          data-testid={`module-toggle-${module}`}
        >
          <p className="text-sm font-semibold leading-tight">{title}</p>
          {blurb && <p className="text-[11px] text-muted-foreground leading-snug line-clamp-2">{blurb}</p>}
        </button>
        <button type="button" onClick={() => setOpen((o) => !o)} aria-label={open ? "Collapse" : "Expand"}>
          {open ? <ChevronUp className="h-4 w-4 text-muted-foreground" /> : <ChevronDown className="h-4 w-4 text-muted-foreground" />}
        </button>
      </div>

      {open && (
        <div className="px-3 pb-3 space-y-2" data-testid={`module-body-${module}`}>
          {txn && (
            <TransactionEditor action={txn} profiles={profiles} purpose={purpose} onPatch={onPatch} />
          )}
          {actions.filter((a) => a !== txn).map((a) => (
            <ActionLine key={a.id} action={a} onToggle={onToggle} />
          ))}
          {actions.length === 0 && (module === "calendar" || module === "trackers") && (
            <ManualAdd module={module} items={items} documentId={documentId} profiles={profiles} onAdd={onAdd} />
          )}
        </div>
      )}
    </div>
  );
}

// ─── The consolidated transaction ────────────────────────────────────────────

function TransactionEditor({
  action: a, profiles, purpose, onPatch,
}: {
  action: ProposedAction;
  profiles: ProfileOption[];
  purpose?: PurposeReading;
  onPatch: (id: string, patch: (a: ProposedAction) => ProposedAction) => void;
}) {
  const p = a.payload || {};
  const isIncome = a.destination === "income";
  const [amountDraft, setAmountDraft] = useState(String(p.amount ?? ""));
  const setPayload = (next: Record<string, any>) =>
    onPatch(a.id, (x) => ({ ...x, payload: { ...x.payload, ...next } }));
  const lines: Array<{ name: string; amount?: number; quantity?: number }> = Array.isArray(p.lineItems) ? p.lineItems : [];
  const profileId = isIncome ? p.profileId : p.linkedProfileId;
  const breakdown = [
    p.subtotal !== undefined ? `Subtotal ${formatMoneyCents(Number(p.subtotal))}` : null,
    p.tax !== undefined ? `Tax ${formatMoneyCents(Number(p.tax))}${p.taxRate ? ` (${p.taxRate})` : ""}` : null,
    p.tip !== undefined ? `Tip ${formatMoneyCents(Number(p.tip))}` : null,
    p.discount !== undefined ? `Discount −${formatMoneyCents(Number(p.discount))}` : null,
    p.gross !== undefined ? `Gross ${formatMoneyCents(Number(p.gross))}` : null,
    p.time ? `at ${p.time}` : null,
  ].filter(Boolean) as string[];
  const refs: Array<{ label: string; value: string }> = Array.isArray(p.references) ? p.references : [];

  /** Expense ↔ income: the person may route the money elsewhere by hand. */
  const switchTo = (dest: "expense" | "income") => {
    if (dest === a.destination) return;
    onPatch(a.id, (x) => {
      const pay = { ...x.payload };
      const name = String(pay.description || pay.name || x.target?.name || "");
      if (dest === "income") {
        pay.name = name; pay.profileId = pay.linkedProfileId; delete pay.linkedProfileId;
      } else {
        pay.description = name; pay.vendor = pay.vendor ?? name; pay.linkedProfileId = pay.profileId;
        pay.category = pay.category || "general"; pay.financialStatus = "paid"; delete pay.profileId;
      }
      delete pay.existingExpenseId;
      const kind = classifyActionKind({ destination: dest, operation: "CREATE", targetKind: dest, savable: true });
      return {
        ...x, destination: dest, operation: "CREATE",
        target: { kind: dest, id: null, name },
        kind, kindLabel: ACTION_KIND_LABEL[kind],
        title: `${dest === "income" ? "Record income" : "Add expense"} — ${formatMoneyCents(Number(pay.amount))}${name ? ` · ${name}` : ""}`,
        savable: true, unsupportedReason: undefined, unsupportedCode: undefined,
        writesLabel: dest === "income" ? `Creates an income entry · ${formatMoneyCents(Number(pay.amount))}` : `Creates an expense · ${formatMoneyCents(Number(pay.amount))} · ${pay.category}`,
        payload: pay,
      };
    });
  };

  return (
    <div className="space-y-2" data-testid={`transaction-${a.id}`}>
      <div className="flex items-center gap-2">
        <span className="micro-label text-muted-foreground whitespace-nowrap" data-testid={`action-operation-${a.id}`}>
          {OP_WORD[a.operation] ?? a.operation} {a.operation === "LINK" ? "· existing record" : isIncome ? "· Income" : "· Finance"}
        </span>
        {a.operation !== "LINK" && (
          <select
            className="ml-auto text-[11px] bg-background border border-border rounded-md px-1.5 py-0.5"
            value={a.destination}
            onChange={(e) => switchTo(e.target.value as "expense" | "income")}
            aria-label="Record as"
            data-testid={`transaction-destination-${a.id}`}
          >
            <option value="expense">Record as expense</option>
            <option value="income">Record as income</option>
          </select>
        )}
      </div>

      <Field label="Amount">
        <Input
          value={amountDraft}
          inputMode="decimal"
          onChange={(e) => {
            const raw = e.target.value;
            setAmountDraft(raw);
            const n = Number(raw.replace(/[$,\s]/g, ""));
            const ok = raw.trim() !== "" && isFinite(n) && n > 0;
            setPayload(ok ? { amount: Math.round(n * 100) / 100, _amountInvalid: false } : { _amountInvalid: true });
          }}
          className={cn("h-8 text-sm", p._amountInvalid && "border-[hsl(0_80%_60%)]")}
          aria-label="Amount"
          aria-invalid={p._amountInvalid === true}
          data-testid="transaction-amount"
        />
      </Field>
      <Field label={isIncome ? "Source" : "Merchant"}>
        <Input
          value={String(isIncome ? p.name ?? "" : p.description ?? "")}
          onChange={(e) => setPayload(isIncome
            ? { name: e.target.value }
            : { description: e.target.value, vendor: e.target.value })}
          className="h-8 text-sm"
          aria-label={isIncome ? "Source" : "Merchant"}
          data-testid="transaction-merchant"
        />
      </Field>
      <Field label="Date">
        <CommitDateInput
          value={String(p.date ?? "")}
          onCommit={(day) => { if (day) setPayload({ date: day }); }}
          className="h-8 w-full rounded-md border border-input bg-background px-2 text-sm"
          aria-label="Date"
          data-testid="transaction-date"
        />
      </Field>
      {!isIncome && (
        <Field label="Category">
          <select
            className="h-8 w-full rounded-md border border-input bg-background px-2 text-sm capitalize"
            value={String(p.category || "general")}
            onChange={(e) => setPayload({ category: e.target.value })}
            aria-label="Category"
            data-testid="transaction-category"
          >
            {EXPENSE_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </Field>
      )}
      <Field label="Profile">
        <select
          className="h-8 w-full rounded-md border border-input bg-background px-2 text-sm"
          value={String(profileId ?? "")}
          onChange={(e) => {
            const chosen = profiles.find((x) => x.id === e.target.value);
            setPayload(isIncome
              ? { profileId: chosen?.id, profileName: chosen?.name }
              : { linkedProfileId: chosen?.id, profileName: chosen?.name });
          }}
          aria-label="Associated profile"
          data-testid="transaction-profile"
        >
          <option value="">No profile</option>
          {profiles.map((x) => (
            <option key={x.id} value={x.id}>{x.name}{x.type === "self" ? " (me)" : ""}</option>
          ))}
        </select>
      </Field>

      {!isIncome && lines.length > 0 && (
        <label className="flex items-center gap-2 pt-1 text-xs cursor-pointer">
          <Switch
            checked={p.includeItems !== false}
            onCheckedChange={(on) => setPayload({ includeItems: on })}
            aria-label="Include itemized purchases"
            data-testid="transaction-include-items"
          />
          Include itemized purchases ({lines.length})
        </label>
      )}
      {!isIncome && lines.length > 0 && p.includeItems !== false && (
        <ul className="text-[11px] text-muted-foreground space-y-0.5 pl-1" data-testid="transaction-items">
          {lines.map((l, i) => (
            <li key={i} className="flex justify-between gap-2">
              <span className="truncate">{l.quantity && l.quantity !== 1 ? `${l.quantity} × ` : ""}{l.name}</span>
              {l.amount !== undefined && <span className="tabular-nums">{formatMoneyCents(Number(l.amount))}</span>}
            </li>
          ))}
        </ul>
      )}
      {(breakdown.length > 0 || refs.length > 0) && (
        <p className="text-[11px] text-muted-foreground leading-snug" data-testid="transaction-breakdown">
          {[...breakdown, ...refs.slice(0, 3).map((r) => `${r.label} ${r.value}`)].join(" · ")}
        </p>
      )}
      {!a.savable && a.unsupportedReason && (
        <p className="text-[11px]" style={{ color: "hsl(38 92% 60%)" }}>{a.unsupportedReason}</p>
      )}
      {a.warnings.map((w, i) => (
        <p key={i} className="text-[11px] flex gap-1.5" style={{ color: w.code === "duplicate_record" ? "hsl(200 90% 65%)" : "hsl(38 92% 60%)" }}
          data-testid={`transaction-warning-${w.code}`}>
          <AlertTriangle className="h-3 w-3 shrink-0 mt-0.5" /> {w.message}
        </p>
      ))}
      {purpose?.purpose === "purchase" && a.operation !== "LINK" && (
        <div className="flex items-start gap-2 rounded-lg border border-border/70 bg-background/40 px-2.5 py-2 text-[11px] italic text-muted-foreground">
          <Info className="h-3.5 w-3.5 shrink-0 mt-0.5 not-italic" />
          For a typical receipt, you'd usually only add the expense.
        </div>
      )}
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[72px_1fr] items-center gap-2">
      <span className="text-xs text-muted-foreground">{label}</span>
      {children}
    </div>
  );
}

// ─── Any other action ────────────────────────────────────────────────────────

function ActionLine({ action: a, onToggle }: { action: ProposedAction; onToggle: (id: string) => void }) {
  return (
    <label
      className={cn("flex items-start gap-2.5 rounded-lg px-2 py-2 cursor-pointer hover:bg-muted/30", !a.selected && "opacity-70")}
      data-testid={`suggested-action-${a.id}`}
    >
      <Checkbox
        checked={a.selected}
        disabled={!a.savable}
        onCheckedChange={() => onToggle(a.id)}
        className="h-3.5 w-3.5 shrink-0 mt-0.5"
        data-testid={`suggested-action-check-${a.id}`}
      />
      <div className="min-w-0 flex-1 text-xs leading-snug">
        <p className="micro-label text-muted-foreground">
          <span data-testid={`action-operation-${a.id}`}>{OP_WORD[a.operation] ?? a.operation}</span>
          {a.kindLabel && <> · <span data-testid={`action-kind-${a.id}`}>{a.kindLabel}</span></>}
        </p>
        <p className="font-semibold">{a.title}</p>
        {a.writesLabel && <p className="text-[11px] text-muted-foreground">{a.writesLabel}</p>}
        <p className="text-[11px] text-muted-foreground truncate" data-testid={`action-target-${a.id}`}>
          {a.target?.name ? a.target.name : ""}
          {a.payload?.profileName ? ` · ${a.payload.profileName}` : ""}
          {a.detail ? ` · ${a.detail}` : ""}
        </p>
        {!a.savable && a.unsupportedReason && (
          <p className="text-[11px]" style={{ color: "hsl(38 92% 60%)" }}>{a.unsupportedReason}</p>
        )}
        {a.warnings.filter((w) => !w.blocking).map((w, i) => (
          <p key={i} className="text-[11px]" style={{ color: "hsl(38 92% 60%)" }}>{w.message}</p>
        ))}
        {a.savable && <ActionEffects effects={a.effects} actionId={a.id} />}
      </div>
    </label>
  );
}

// ─── Adding one by hand ──────────────────────────────────────────────────────

function ManualAdd({
  module, items, documentId, profiles, onAdd,
}: {
  module: "calendar" | "trackers";
  items: ExtractionItem[];
  documentId: string;
  profiles: ProfileOption[];
  onAdd: (a: ProposedAction) => void;
}) {
  const [rowId, setRowId] = useState(items[0]?.id ?? "");
  const [name, setName] = useState("");
  const row = items.find((i) => i.id === rowId);
  const self = profiles.find((x) => x.type === "self");
  if (items.length === 0) return null;
  const add = () => {
    if (!row) return;
    const label = name.trim() || row.label;
    const isCal = module === "calendar";
    const date = String(row.date || row.value || "").slice(0, 10);
    const numeric = Number(String(row.value ?? "").replace(/[$,%\s]/g, ""));
    const destination = isCal ? "calendar" : "tracker";
    const operation = isCal ? "CREATE" : "APPEND";
    const kind = classifyActionKind({ destination, operation, targetKind: isCal ? "event" : "tracker", savable: true });
    onAdd({
      id: `manual-${destination}-${row.id}`,
      operation, destination,
      destinationOptions: [destination],
      target: { kind: isCal ? "event" : "tracker", id: null, name: label },
      roles: [],
      title: isCal ? `${label} — ${date}` : `Add to ${label} — ${row.value}`,
      detail: "You added this",
      factIds: [],
      itemIds: [row.id],
      payload: isCal
        ? { title: label, date, createEvent: true, _source: { documentId, itemIds: [row.id] } }
        : {
            trackerName: label, values: { value: numeric }, unit: row.unit || "",
            category: "custom", profileId: self?.id, profileName: self?.name,
            _source: { documentId, itemIds: [row.id] },
          },
      origin: "manual",
      selected: true,
      confidence: 1,
      warnings: [],
      stage: isCal ? 4 : 2,
      dedupeKey: `manual|${documentId}|${destination}|${row.id}`,
      savable: true,
      kind, kindLabel: ACTION_KIND_LABEL[kind],
      writesLabel: isCal ? `Creates a calendar event on ${date}` : `Adds an entry to the ${label} tracker (creates it if you have none)`,
    });
  };
  return (
    <div className="space-y-1.5 rounded-lg border border-dashed border-border/70 p-2" data-testid={`manual-add-${module}`}>
      <p className="text-[11px] text-muted-foreground">
        Nothing was suggested here. Add one from a value on this document:
      </p>
      <select
        className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs"
        value={rowId}
        onChange={(e) => setRowId(e.target.value)}
        aria-label={module === "calendar" ? "Date from the document" : "Value from the document"}
        data-testid={`manual-add-row-${module}`}
      >
        {items.map((i) => <option key={i.id} value={i.id}>{i.label}: {String(i.value ?? "")}</option>)}
      </select>
      <Input
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder={module === "calendar" ? "Event title" : "Tracker name"}
        className="h-8 text-xs"
        data-testid={`manual-add-name-${module}`}
      />
      <Button size="sm" variant="outline" className="h-7 w-full text-[11px] gap-1" onClick={add} data-testid={`manual-add-submit-${module}`}>
        <Plus className="h-3 w-3" /> {module === "calendar" ? "Add to Calendar" : "Add to a tracker"}
      </Button>
    </div>
  );
}
