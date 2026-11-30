// AI Reflection on a journal entry (owner requests 2026-11-30).
//
//  - OPTIONAL: an entry stays a personal entry unless the person taps AI
//    Reflection ("A journal entry should remain a personal entry unless the
//    user chooses to attach an AI reflection"). Opening an entry READS its
//    saved reflection and generates nothing (Rule 3).
//  - What is attached is one short paragraph, shown directly under the entry
//    in a compact section with a purple AI mark that folds away
//    (`JournalReflectionSection`).
//  - A tap saves the entry, then asks in the BACKGROUND: the person can keep
//    writing, start another entry or leave, and the reflection lands beside
//    the entry it was made for (its own query key) whenever it arrives.
//  - Reopening the entry later shows the saved reflection without asking the
//    AI again. When the entry has changed since, the section says so and
//    Refresh REPLACES it (one row per entry, never a second one). Delete
//    takes two taps (Rule 8). The entry is never changed (W5).
//  - A failed read is "Couldn't load", with a retry — never "no reflection"
//    (Rule 7).
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Loader2, RefreshCw, Sparkles, Trash2 } from "lucide-react";
import { REFLECTION_MIN_WORDS, entryFingerprint, wordCount, type SavedJournalReflection } from "@shared/journal-reflection";
import { apiRequest } from "@/lib/queryClient";
import { useConfirmArm } from "@/hooks/useConfirmArm";
import { aiErrorText } from "@/components/workspace/WorkspaceShell";

const PURPLE = "262 70% 62%";
export const reflectionKey = (entryId: string | null) => ["/api/workspace/journal/entries", entryId, "reflection"] as const;
/** apiRequest throws "<status>: <body>". */
const isUnavailable = (err: unknown) => /^503\b/.test(String((err as any)?.message ?? ""));
/** Errors for an entry that has no id yet. */
const NEW = "__new";
const url = (entryId: string) => `/api/workspace/journal/entries/${entryId}/reflection`;

export interface ReflectionController {
  /** The saved reflection: undefined while loading, null when there is none. */
  saved: SavedJournalReflection | null | undefined;
  loadFailed: boolean;
  /** The server answered "not available yet" (503), not a failure to read. */
  unavailable: boolean;
  retryLoad: () => void;
  /** A reflection for THIS entry is being written. */
  busy: boolean;
  error: string | null;
  canReflect: boolean;
  /** Words still needed before a reflection can be made (0 when there are enough). */
  wordsShort: number;
  /** "Write a little more" is showing (after a tap on a short entry). */
  tooShort: boolean;
  /** The section shows its body (folded away otherwise). */
  expanded: boolean;
  toggle: () => void;
  /** The button: opens the saved one, or asks for one. */
  press: () => void;
  regenerate: () => void;
  remove: () => Promise<void>;
  stale: boolean;
  /** Something to show under the entry. */
  visible: boolean;
}

/**
 * `ensureSaved` flushes the entry to the server and answers its id (null when
 * the save failed): a reflection is made from the SAVED entry.
 */
export function useJournalReflection(opts: { entryId: string | null; text: string; ensureSaved: () => Promise<string | null> }): ReflectionController {
  const { entryId, text, ensureSaved } = opts;
  const qc = useQueryClient();
  // Per entry, so a reflection still on its way for one entry neither blocks
  // nor shows on another.
  const [busyFor, setBusyFor] = useState<Record<string, boolean>>({});
  const [errorFor, setErrorFor] = useState<Record<string, string>>({});
  const [pendingNew, setPendingNew] = useState(false); // tapped before the entry had an id
  const [tooShort, setTooShort] = useState(false);
  const [expanded, setExpanded] = useState(true);
  const query = useQuery<{ reflection: SavedJournalReflection | null }>({
    queryKey: reflectionKey(entryId),
    enabled: !!entryId,
    queryFn: () => apiRequest("GET", url(entryId!)).then((r) => r.json()),
    staleTime: 5 * 60_000,
    // A 503 is "not available yet" (the store is not there): asking again at once changes nothing.
    retry: (n, err) => n < 1 && !isUnavailable(err),
    retryDelay: 500,
  });
  // Another entry: its own section, unfolded. A new entry getting its id from
  // its first save is the same entry.
  const prevId = useRef(entryId);
  useEffect(() => {
    const was = prevId.current;
    prevId.current = entryId;
    if (was !== entryId && !(was === null && pendingNew)) { setTooShort(false); setExpanded(true); }
    if (entryId) setPendingNew(false);
  }, [entryId, pendingNew]);

  const saved = !entryId ? null : query.data ? (query.data.reflection ?? null) : undefined;
  const words = wordCount(text);
  const canReflect = words >= REFLECTION_MIN_WORDS;
  const busy = entryId ? !!busyFor[entryId] : pendingNew;
  const error = errorFor[entryId ?? NEW] ?? null;

  const generate = async () => {
    setTooShort(false);
    setExpanded(true);
    if (!entryId) setPendingNew(true);
    let id: string | null = entryId;
    try {
      id = await ensureSaved();
      if (!id) throw new Error("Your entry couldn't be saved, so there is nothing to reflect on yet. Try again in a moment.");
      setBusyFor((m) => ({ ...m, [id!]: true }));
      setErrorFor((m) => { const n = { ...m }; delete n[id!]; return n; });
      const r = await apiRequest("POST", url(id));
      const j = await r.json();
      if (!j?.reflection?.reflection) throw new Error("The AI did not return a reflection.");
      qc.setQueryData(reflectionKey(id), { reflection: j.reflection });
    } catch (err) {
      const key = id || entryId || NEW;
      setErrorFor((m) => ({ ...m, [key]: aiErrorText(err) }));
    } finally {
      if (id) setBusyFor((m) => { const n = { ...m }; delete n[id!]; return n; });
      setPendingNew(false);
    }
  };

  const loadFailed = query.isError && !query.data;
  const unavailable = loadFailed && isUnavailable(query.error);
  return {
    saved, loadFailed, unavailable,
    retryLoad: () => void query.refetch(),
    busy, error, canReflect, wordsShort: Math.max(0, REFLECTION_MIN_WORDS - words), tooShort: tooShort && !canReflect,
    expanded, toggle: () => setExpanded((v) => !v),
    press: () => {
      if (busy) { setExpanded(true); return; }
      // A saved one (or one still loading, or failed to load): show it — a tap
      // never makes a second one blind.
      if (saved || (entryId && saved === undefined && !unavailable)) { setExpanded(true); setTooShort(false); return; }
      // Too little written: say how much more, never a greyed button.
      if (!canReflect) { setTooShort(true); return; }
      void generate();
    },
    regenerate: () => { if (canReflect) void generate(); else setTooShort(true); },
    remove: async () => {
      if (!entryId) return;
      try {
        await apiRequest("DELETE", url(entryId));
        qc.setQueryData(reflectionKey(entryId), { reflection: null });
        void qc.invalidateQueries({ queryKey: reflectionKey(entryId) });
      } catch (err) {
        setErrorFor((m) => ({ ...m, [entryId]: aiErrorText(err) }));
      }
    },
    stale: !!saved && saved.fingerprint !== entryFingerprint(text),
    visible: !!saved || busy || !!error || (tooShort && !canReflect) || (loadFailed && !unavailable),
  };
}

/** The button in the entry's options line. */
export function JournalReflectionButton({ ctl }: { ctl: ReflectionController }) {
  const has = !!ctl.saved;
  return (
    <button type="button" onClick={ctl.press}
      title={has ? "Show the reflection saved with this entry" : "Optional: attach a short AI reflection to this entry. Nothing is made until you tap."}
      className="h-7 pl-2 pr-2.5 rounded-full text-xs font-semibold flex items-center gap-1 shrink-0 border transition-colors border-[hsl(var(--accent-hsl)/0.45)] text-[hsl(var(--accent-hsl))] hover:bg-[hsl(var(--accent-hsl)/0.1)]"
      data-testid="button-journal-reflection">
      {ctl.busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
      AI Reflection
      {has && <span className="h-1.5 w-1.5 rounded-full bg-[hsl(var(--accent-hsl))]" aria-label="saved" data-testid="journal-reflection-saved-dot" />}
    </button>
  );
}

const fmtWhen = (iso: string) => {
  const d = new Date(iso);
  return isNaN(d.getTime()) ? "" : d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
};

/** The reflection under the entry: compact, folds away, never in the way of the writing. */
export function JournalReflectionSection({ ctl }: { ctl: ReflectionController }) {
  const { confirm, isArmed } = useConfirmArm();
  if (!ctl.visible) return null;
  const s = ctl.saved;
  const small = "h-7 px-2.5 rounded-full border border-border text-[11px] flex items-center gap-1 disabled:opacity-50";
  return (
    <section aria-label="AI Reflection" data-expanded={ctl.expanded ? "1" : "0"}
      className="mt-3 rounded-xl border border-[hsl(262_70%_62%/0.3)] bg-[hsl(262_70%_62%/0.05)]" data-testid="journal-reflection-panel">
      <button type="button" onClick={ctl.toggle} aria-expanded={ctl.expanded}
        className="w-full flex items-center gap-2 px-3 py-2 text-left" data-testid="button-journal-reflection-toggle">
        <span className="h-5 w-5 rounded-full flex items-center justify-center shrink-0" style={{ background: `hsl(${PURPLE} / 0.15)` }}>
          <Sparkles className="h-3 w-3" style={{ color: `hsl(${PURPLE})` }} />
        </span>
        <span className="text-xs font-semibold" style={{ color: `hsl(${PURPLE})` }}>AI Reflection</span>
        <span className="text-[11px] text-muted-foreground truncate flex-1" data-testid="journal-reflection-meta">
          {ctl.busy ? "Writing…" : s ? fmtWhen(s.createdAt) : ""}
        </span>
        {ctl.expanded ? <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" /> : <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />}
      </button>
      {ctl.expanded && (
        <div className="px-3 pb-3 -mt-0.5 space-y-2" data-testid="journal-reflection-body">
          {s?.safety && (
            <p className="rounded-lg border border-amber-500/50 bg-amber-500/10 px-2.5 py-2 text-[13px]" role="note" data-testid="journal-reflection-safety">{s.safety}</p>
          )}
          {ctl.busy && !s ? (
            <p className="text-[13px] text-muted-foreground flex items-center gap-2" data-testid="journal-reflection-loading">
              <Loader2 className="h-3.5 w-3.5 animate-spin" style={{ color: `hsl(${PURPLE})` }} /> Reading your entry. You can keep writing or start another — it will be saved here.
            </p>
          ) : ctl.error && !s ? (
            <div className="text-[13px]" data-testid="journal-reflection-error">
              <p className="text-destructive">{ctl.error}</p>
              <button type="button" className={`${small} mt-1.5`} onClick={ctl.regenerate}>Try again</button>
            </div>
          ) : ctl.tooShort && !s ? (
            <p className="text-[13px] text-muted-foreground" data-testid="journal-reflection-too-short">
              Write a little more first — {ctl.wordsShort === 1 ? "one more word" : `about ${ctl.wordsShort} more words`} — then tap AI Reflection again.
            </p>
          ) : ctl.loadFailed && !s ? (
            <div className="text-[13px]" data-testid="journal-reflection-load-error">
              <p className="text-destructive">Couldn't load the reflection saved with this entry.</p>
              <button type="button" className={`${small} mt-1.5`} onClick={ctl.retryLoad}>Retry</button>
            </div>
          ) : s ? (
            <>
              <p className={`text-[14px] leading-6 ${ctl.busy ? "opacity-60" : ""}`} data-testid="reflection-summary">{s.reflection.summary}</p>
              {ctl.error && <p className="text-[12px] text-destructive" data-testid="journal-reflection-error">{ctl.error}</p>}
              {ctl.stale && !ctl.busy && (
                <p className="text-[11px] text-muted-foreground" data-testid="journal-reflection-stale">You've changed this entry since this reflection was written.</p>
              )}
              <div className="flex items-center gap-1.5 flex-wrap">
                <button type="button" onClick={ctl.regenerate} disabled={ctl.busy} className={small} data-testid="button-journal-reflection-again">
                  {ctl.busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />} {ctl.busy ? "Refreshing…" : "Refresh"}
                </button>
                <button type="button" onClick={() => confirm("reflection", () => void ctl.remove())}
                  className={`h-7 px-2.5 rounded-full text-[11px] flex items-center gap-1 ${isArmed("reflection") ? "bg-destructive text-destructive-foreground" : "border border-border text-muted-foreground"}`}
                  aria-label={isArmed("reflection") ? "Tap again to remove this reflection" : "Remove this reflection"} data-testid="button-journal-reflection-delete">
                  <Trash2 className="h-3 w-3" /> {isArmed("reflection") ? "Tap again to remove" : "Remove"}
                </button>
              </div>
              <p className="text-[11px] leading-4 text-muted-foreground">{s.boundary}</p>
            </>
          ) : null}
        </div>
      )}
    </section>
  );
}
