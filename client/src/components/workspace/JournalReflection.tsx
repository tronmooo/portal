// AI Reflection inside a journal entry (owner request 2026-11-30): an
// optional button that, once the person has written, opens a panel with a
// personal reading of the entry — what I'm hearing, what might be underneath,
// another way to look at it, patterns across their entries, something to try
// and "What You Might Need to Hear".
//
//  - Nothing is generated or shown on its own. Opening an entry READS the
//    saved reflection (to label the button), and only a tap opens the panel.
//    A tap on an entry with no reflection saves the entry, then asks for one.
//  - The reflection is kept beside the entry; reopening the entry later shows
//    it again without asking the AI. "Reflect again" replaces it, Delete (two
//    taps, Rule 8) removes it. The entry is never changed (W5).
//  - When the entry has changed since, the panel says so.
//  - A failed read is "Couldn't load", with a retry — never "no reflection"
//    (Rule 7).
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronUp, Heart, Loader2, RefreshCw, Sparkles, Trash2, X } from "lucide-react";
import {
  REFLECTION_MIN_WORDS, REFLECTION_NEED_TO_HEAR, entryFingerprint, wordCount, type SavedJournalReflection,
} from "@shared/journal-reflection";
import { apiRequest } from "@/lib/queryClient";
import { parseLocalDate } from "@/lib/format";
import { useConfirmArm } from "@/hooks/useConfirmArm";
import { aiErrorText } from "@/components/workspace/WorkspaceShell";

const ACCENT = "262 70% 62%";
export const reflectionKey = (entryId: string | null) => ["/api/workspace/journal/entries", entryId, "reflection"] as const;
/** apiRequest throws "<status>: <body>". */
const isUnavailable = (err: unknown) => /^503\b/.test(String((err as any)?.message ?? ""));
const url = (entryId: string) => `/api/workspace/journal/entries/${entryId}/reflection`;

export interface ReflectionController {
  /** The saved reflection: undefined while loading, null when there is none. */
  saved: SavedJournalReflection | null | undefined;
  loadFailed: boolean;
  /** The server answered "not available yet" (503), not a failure to read. */
  unavailable: boolean;
  retryLoad: () => void;
  open: boolean;
  busy: boolean;
  error: string | null;
  canReflect: boolean;
  /** Words still needed before a reflection can be made (0 when there are enough). */
  wordsShort: number;
  /** The button: opens the saved one, or makes one. */
  press: () => void;
  regenerate: () => void;
  remove: () => Promise<void>;
  close: () => void;
  stale: boolean;
}

/**
 * `ensureSaved` flushes the entry to the server and answers its id (null when
 * the save failed): a reflection is made from the SAVED entry.
 */
export function useJournalReflection(opts: { entryId: string | null; text: string; ensureSaved: () => Promise<string | null> }): ReflectionController {
  const { entryId, text, ensureSaved } = opts;
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const query = useQuery<{ reflection: SavedJournalReflection | null }>({
    queryKey: reflectionKey(entryId),
    enabled: !!entryId,
    queryFn: () => apiRequest("GET", url(entryId!)).then((r) => r.json()),
    staleTime: 5 * 60_000,
    // A 503 is "not available yet" (the store is not there): asking again at once changes nothing.
    retry: (n, err) => n < 1 && !isUnavailable(err),
    retryDelay: 500,
  });
  // Another entry: the panel belongs to the one it was opened on. A new entry
  // getting its id from its first save is the same entry.
  const prevId = useRef(entryId);
  useEffect(() => {
    const was = prevId.current;
    prevId.current = entryId;
    if (was !== null && was !== entryId) { setOpen(false); setError(null); }
  }, [entryId]);

  const saved = !entryId ? null : query.data ? (query.data.reflection ?? null) : undefined;
  const words = wordCount(text);
  const canReflect = words >= REFLECTION_MIN_WORDS;

  const generate = async () => {
    setOpen(true);
    setError(null);
    setBusy(true);
    try {
      const id = await ensureSaved();
      if (!id) throw new Error("Your entry couldn't be saved, so there is nothing to reflect on yet. Try again in a moment.");
      const r = await apiRequest("POST", url(id));
      const j = await r.json();
      if (!j?.reflection?.reflection) throw new Error("The AI did not return a reflection.");
      qc.setQueryData(reflectionKey(id), { reflection: j.reflection });
    } catch (err) {
      setError(aiErrorText(err));
    } finally {
      setBusy(false);
    }
  };

  return {
    saved, loadFailed: query.isError && !query.data,
    unavailable: query.isError && !query.data && isUnavailable(query.error),
    retryLoad: () => void query.refetch(),
    open, busy, error, canReflect, wordsShort: Math.max(0, REFLECTION_MIN_WORDS - words),
    press: () => {
      if (open) { setOpen(false); return; }
      // A saved one, or one still loading (or failed to load): the panel shows
      // it, its loading or its error — a tap never makes a second one blind.
      if (saved || (entryId && saved === undefined)) { setError(null); setOpen(true); return; }
      // Too little written: the panel says how much more, instead of a greyed
      // button that never says why (owner, 2026-11-30: an 11-word entry, a
      // dim button, "still not working").
      if (!canReflect) { setError(null); setOpen(true); return; }
      void generate();
    },
    regenerate: () => void generate(),
    remove: async () => {
      if (!entryId) return;
      try {
        await apiRequest("DELETE", url(entryId));
        qc.setQueryData(reflectionKey(entryId), { reflection: null });
        void qc.invalidateQueries({ queryKey: reflectionKey(entryId) });
        setOpen(false);
      } catch (err) {
        setError(aiErrorText(err));
      }
    },
    close: () => setOpen(false),
    stale: !!saved && saved.fingerprint !== entryFingerprint(text),
  };
}

/** The button in the entry's options line. */
export function JournalReflectionButton({ ctl }: { ctl: ReflectionController }) {
  const has = !!ctl.saved;
  // Never greyed out for being short: a tap explains (in the panel) what it needs.
  return (
    <button type="button" onClick={ctl.press} disabled={ctl.busy && !ctl.open} aria-expanded={ctl.open}
      title={has ? "Open the reflection saved with this entry" : "A personal reflection on what you wrote. Optional — nothing is made until you tap."}
      className="h-7 pl-2 pr-2.5 rounded-full text-xs font-semibold flex items-center gap-1 shrink-0 border transition-colors disabled:opacity-50 border-[hsl(var(--accent-hsl)/0.45)] text-[hsl(var(--accent-hsl))] hover:bg-[hsl(var(--accent-hsl)/0.1)] aria-expanded:bg-[hsl(var(--accent-hsl))] aria-expanded:text-white aria-expanded:border-transparent"
      data-testid="button-journal-reflection">
      {ctl.busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
      AI Reflection
      {has && !ctl.open && <span className="h-1.5 w-1.5 rounded-full bg-[hsl(var(--accent-hsl))]" aria-label="saved" data-testid="journal-reflection-saved-dot" />}
    </button>
  );
}

const fmtDay = (d: string) => (parseLocalDate(d) ?? new Date(d)).toLocaleDateString(undefined, { month: "short", day: "numeric" });
const fmtWhen = (iso: string) => {
  const d = new Date(iso);
  return isNaN(d.getTime()) ? "" : d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
};

function Section({ label, children, testId }: { label: string; children: React.ReactNode; testId: string }) {
  return (
    <section data-testid={testId}>
      <h3 className="micro-label text-[hsl(var(--accent-hsl))] mb-1.5">{label}</h3>
      {children}
    </section>
  );
}

/**
 * The panel: a sheet over the bottom of the page that can be expanded to the
 * whole writing area and closed at any time (X, or Escape).
 */
export function JournalReflectionPanel({ ctl, onOpenDay }: { ctl: ReflectionController; onOpenDay: (day: string) => void }) {
  const [expanded, setExpanded] = useState(false);
  const { confirm, isArmed } = useConfirmArm();
  useEffect(() => {
    if (!ctl.open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") ctl.close(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [ctl.open, ctl]);
  if (!ctl.open) return null;
  const s = ctl.saved;
  const r = s?.reflection;

  return (
    <div role="dialog" aria-modal="false" aria-label="AI Reflection"
      className={`absolute inset-x-0 bottom-0 z-30 flex flex-col rounded-t-2xl border-t border-x border-[hsl(var(--accent-hsl)/0.35)] bg-card shadow-[0_-12px_40px_-12px_hsl(var(--accent-hsl)/0.45)] transition-[max-height,height] duration-300 ${expanded ? "top-0 rounded-t-none" : "max-h-[62%]"}`}
      data-expanded={expanded ? "1" : "0"} data-testid="journal-reflection-panel">
      <div className="h-1 rounded-t-2xl shrink-0" style={{ background: `linear-gradient(90deg, hsl(${ACCENT}), hsl(320 70% 65%), hsl(200 75% 60%))` }} />
      <header className="flex items-center gap-2 px-3 sm:px-4 py-2 shrink-0 border-b border-border/60">
        <span className="h-7 w-7 rounded-full flex items-center justify-center shrink-0" style={{ background: `hsl(${ACCENT} / 0.15)` }}>
          <Sparkles className="h-3.5 w-3.5" style={{ color: `hsl(${ACCENT})` }} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold leading-tight">AI Reflection</p>
          <p className="text-[11px] text-muted-foreground truncate" data-testid="journal-reflection-meta">
            {ctl.busy ? "Reading your entry…" : s ? `Saved with this entry · ${fmtWhen(s.createdAt)}${s.entriesRead ? ` · read ${s.entriesRead} other ${s.entriesRead === 1 ? "entry" : "entries"}` : ""}` : "Only for you · your entry is not changed"}
          </p>
        </div>
        <button type="button" onClick={() => setExpanded((v) => !v)} aria-label={expanded ? "Make the reflection smaller" : "Expand the reflection"}
          className="h-8 w-8 rounded-full flex items-center justify-center text-muted-foreground hover:bg-muted shrink-0" data-testid="button-journal-reflection-expand">
          {expanded ? <ChevronDown className="h-4 w-4" /> : <ChevronUp className="h-4 w-4" />}
        </button>
        <button type="button" onClick={ctl.close} aria-label="Close the reflection"
          className="h-8 w-8 rounded-full flex items-center justify-center text-muted-foreground hover:bg-muted shrink-0" data-testid="button-journal-reflection-close">
          <X className="h-4 w-4" />
        </button>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-3 sm:px-5 py-3" data-testid="journal-reflection-body">
        <div className="max-w-2xl mx-auto space-y-4">
          {ctl.busy ? (
            <div className="py-6 flex flex-col items-center text-center gap-2" data-testid="journal-reflection-loading">
              <Loader2 className="h-5 w-5 animate-spin" style={{ color: `hsl(${ACCENT})` }} />
              <p className="text-sm text-muted-foreground">Taking in what you wrote…</p>
              <p className="text-[11px] text-muted-foreground">This can take up to half a minute.</p>
            </div>
          ) : ctl.error ? (
            <div className="py-4 text-sm" data-testid="journal-reflection-error">
              <p className="text-destructive">{ctl.error}</p>
              <button type="button" className="mt-2 h-8 px-3 rounded-full border border-border text-xs" onClick={ctl.regenerate}>Try again</button>
            </div>
          ) : ctl.unavailable && !s ? (
            <div className="py-4 text-sm" data-testid="journal-reflection-unavailable">
              <p className="text-muted-foreground">AI Reflection isn't switched on for your account yet. Your entry is saved and nothing you wrote is affected — try again in a little while.</p>
              <button type="button" className="mt-2 h-8 px-3 rounded-full border border-border text-xs" onClick={ctl.retryLoad}>Try again</button>
            </div>
          ) : ctl.loadFailed && !s ? (
            <div className="py-4 text-sm" data-testid="journal-reflection-load-error">
              <p className="text-destructive">Couldn't load the reflection saved with this entry.</p>
              <button type="button" className="mt-2 h-8 px-3 rounded-full border border-border text-xs" onClick={ctl.retryLoad}>Retry</button>
            </div>
          ) : !s && !ctl.canReflect ? (
            <div className="py-4 text-sm" data-testid="journal-reflection-too-short">
              <p className="text-muted-foreground">Write a little more first — {ctl.wordsShort === 1 ? "one more word" : `about ${ctl.wordsShort} more words`}, so the reflection has something of yours to work with. Then tap AI Reflection again.</p>
            </div>
          ) : s === undefined ? (
            <p className="py-4 text-sm text-muted-foreground flex items-center gap-2" data-testid="journal-reflection-reading-saved"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Looking for a saved reflection…</p>
          ) : !r ? (
            <div className="py-4 text-sm" data-testid="journal-reflection-empty">
              <p className="text-muted-foreground">No reflection is saved with this entry yet.</p>
              <button type="button" onClick={ctl.regenerate} disabled={!ctl.canReflect} className="mt-2 h-8 px-3 rounded-full text-white text-xs font-semibold disabled:opacity-50" style={{ background: `hsl(${ACCENT})` }}>Reflect on this entry</button>
            </div>
          ) : (
            <>
              {s?.safety && (
                <p className="rounded-xl border border-amber-500/50 bg-amber-500/10 px-3 py-2.5 text-sm" role="note" data-testid="journal-reflection-safety">{s.safety}</p>
              )}
              {ctl.stale && (
                <div className="flex items-center gap-2 rounded-lg bg-muted/60 px-3 py-2 text-[12px]" data-testid="journal-reflection-stale">
                  <span className="flex-1 text-muted-foreground">You've changed this entry since this reflection was written.</span>
                  <button type="button" onClick={ctl.regenerate} disabled={!ctl.canReflect} className="h-7 px-2.5 rounded-full border border-border text-xs shrink-0 disabled:opacity-50">Reflect again</button>
                </div>
              )}
              <Section label="What I'm hearing" testId="reflection-reading">
                <p className="text-[15px] leading-7 whitespace-pre-wrap">{r.reading}</p>
              </Section>
              {r.emotions.length > 0 && (
                <Section label="What might be underneath" testId="reflection-emotions">
                  <ul className="space-y-2">
                    {r.emotions.map((e) => (
                      <li key={e.name} className="rounded-xl border border-border/70 px-3 py-2">
                        <span className="inline-flex items-center h-6 px-2.5 rounded-full text-[12px] font-semibold capitalize" style={{ background: `hsl(${ACCENT} / 0.14)`, color: `hsl(${ACCENT})` }}>{e.name}</span>
                        <p className="text-sm mt-1.5 leading-6">{e.note}</p>
                        {e.quote && <p className="text-[12px] text-muted-foreground italic mt-1">“{e.quote}”</p>}
                      </li>
                    ))}
                  </ul>
                </Section>
              )}
              {r.perspectives.length > 0 && (
                <Section label="Another way to look at it" testId="reflection-perspectives">
                  <ul className="space-y-1.5">
                    {r.perspectives.map((p, i) => <li key={i} className="text-sm leading-6 pl-3 border-l-2" style={{ borderColor: `hsl(${ACCENT} / 0.5)` }}>{p}</li>)}
                  </ul>
                </Section>
              )}
              {r.patterns.length > 0 && (
                <Section label="Patterns across your entries" testId="reflection-patterns">
                  <ul className="space-y-2">
                    {r.patterns.map((p, i) => (
                      <li key={i} className="text-sm leading-6">
                        {p.text}
                        <span className="flex flex-wrap gap-1 mt-1">
                          {p.days.slice(0, 6).map((d) => (
                            <button key={d} type="button" onClick={() => onOpenDay(d)} className="h-6 px-2 rounded-full bg-muted text-[11px] hover:bg-muted/70" title="Open this day's entry" data-testid={`reflection-day-${d}`}>{fmtDay(d)}</button>
                          ))}
                        </span>
                      </li>
                    ))}
                  </ul>
                </Section>
              )}
              {r.suggestions.length > 0 && (
                <Section label="Something you might try" testId="reflection-suggestions">
                  <ul className="space-y-1.5">
                    {r.suggestions.map((p, i) => (
                      <li key={i} className="text-sm leading-6 flex gap-2"><span className="mt-2 h-1.5 w-1.5 rounded-full shrink-0" style={{ background: `hsl(${ACCENT})` }} />{p}</li>
                    ))}
                  </ul>
                </Section>
              )}
              <section className="rounded-2xl px-4 py-3.5" style={{ background: `linear-gradient(135deg, hsl(${ACCENT} / 0.16), hsl(320 70% 65% / 0.10))` }} data-testid="reflection-need-to-hear">
                <h3 className="text-sm font-semibold flex items-center gap-1.5 mb-1.5"><Heart className="h-3.5 w-3.5" style={{ color: `hsl(${ACCENT})` }} />{REFLECTION_NEED_TO_HEAR}</h3>
                <p className="text-[15px] leading-7 whitespace-pre-wrap">{r.needToHear}</p>
              </section>
              <div className="flex items-center gap-2 flex-wrap pt-1">
                <button type="button" onClick={ctl.regenerate} disabled={!ctl.canReflect}
                  className="h-8 px-3 rounded-full border border-border text-xs flex items-center gap-1 disabled:opacity-50" data-testid="button-journal-reflection-again">
                  <RefreshCw className="h-3.5 w-3.5" /> Reflect again
                </button>
                <button type="button" onClick={() => confirm("reflection", () => void ctl.remove())}
                  className={`h-8 px-3 rounded-full text-xs flex items-center gap-1 ${isArmed("reflection") ? "bg-destructive text-destructive-foreground" : "border border-border text-muted-foreground"}`}
                  aria-label={isArmed("reflection") ? "Tap again to delete this reflection" : "Delete this reflection"} data-testid="button-journal-reflection-delete">
                  <Trash2 className="h-3.5 w-3.5" /> {isArmed("reflection") ? "Tap again to delete" : "Delete reflection"}
                </button>
              </div>
              <p className="text-[11px] text-muted-foreground pb-2">{s?.boundary}</p>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
