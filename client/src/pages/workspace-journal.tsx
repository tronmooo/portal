// Journal workspace (owner request 2026-11-22/23): a quiet page to write on.
// Past days run down the left as a timeline, each with its mood; the middle
// is today's page — the date, how you feel, a prompt if you want one, the
// writing, and photos. The AI at the bottom reads the journal (a summary of
// today or the week, themes, mood) and never rewrites what was written.
//
// It writes through the same journal API as the Journal page and chat:
//  - A new entry is a DRAFT create, then updates to that same entry (J1).
//  - A mood is sent as picked only when it was picked; otherwise it is
//    detected from the text (J2).
//  - Leaving or finishing titles an untitled entry from its text (J8).
//  - Opening writes nothing (Rule 3); a failed list is an error with a retry
//    (Rule 7); delete takes two taps (Rule 8); the X saves, then leaves (W2).
//
// Phone layout (owner, 2026-11-23): the shared header (X | day | Save), then
// ONE scroll area — a compact options line (whose journal, date, new, attach,
// delete), single-line mood chips, the title, and a writing area that grows
// with the entry (no height or length limit) — then the attachments as small
// thumbnails and file rows.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { BookOpen, Compass, FileText, Feather, HeartHandshake, History, Loader2, PenLine, Plus, Sprout, Trash2, TrendingUp, X } from "lucide-react";
import { EMOTIONS, LEVEL_LABELS, feelingTags, journalEmotions, journalStress, type Emotion } from "@shared/journal-feelings";
import { REFLECTION_BOUNDARY } from "@shared/workspace-intel";
import {
  AiConversation, DictateButton, DraftRecoveryBar, VersionHistory, WorkspaceTabs,
  readLastOpened, rememberLastOpened, useDraftRecovery, type WorkspaceTab,
} from "@/components/workspace/WorkspaceApp";
import { GuidedJournaling, JournalInsightsTab, JournalTrends, PastEntries } from "@/components/workspace/JournalTabs";
import { JournalReflectionButton, JournalReflectionSection, useJournalReflection } from "@/components/workspace/JournalReflection";
import type { JournalEntry, MoodLevel } from "@shared/schema";
import { detectMoodFromText } from "@shared/mood-detect";
import { getUserToday } from "@shared/timezone";
import { JOURNAL_MAX_FILES, JOURNAL_MAX_PHOTOS, journalFileIds, journalLabels, journalPhotoIds, journalTagsFor } from "@shared/journal-photos";
import { apiRequest, BROWSER_TIMEZONE } from "@/lib/queryClient";
import { invalidateDomain } from "@/lib/cache-bus";
import { parseLocalDate } from "@/lib/format";
import { useDocumentBlobUrl } from "@/lib/document-preview";
import { useToast } from "@/hooks/use-toast";
import { useConfirmArm } from "@/hooks/useConfirmArm";
import { useProfileScope } from "@/hooks/useProfileScope";
import { scopeLabel, setFilterEveryone } from "@/lib/profileFilter";
import { MOOD_CONFIG } from "@/pages/journal";
import {
  AttachMenu, WorkspaceShell, WorkspaceAiBar, aiErrorText, leaveWorkspace, readFileAsDataUrl, useAutoGrow,
} from "@/components/workspace/WorkspaceShell";
import { hashNavigate } from "@/lib/hashNavigate";

/** Guided prompts. Fixed, never generated. */
export const JOURNAL_PROMPTS = [
  "What went well today?",
  "What is on my mind right now?",
  "What am I grateful for?",
  "What was hard today, and what did I learn from it?",
  "What do I want tomorrow to look like?",
];
export const JOURNAL_AUTOSAVE_MS = 1500;
const ACCENT = "262 70% 62%"; // the Journal's colour everywhere in the app
export const JOURNAL_ATTACH_MAX_BYTES = 10 * 1024 * 1024;
const MOODS = Object.keys(MOOD_CONFIG) as MoodLevel[];

/** The Journal app's own navigation (owner request 2026-11-25). */
export type JournalTab = "new" | "past" | "coach" | "insights" | "trends" | "guided" | "growth";
const JOURNAL_TABS: WorkspaceTab<JournalTab>[] = [
  { id: "new", label: "New Entry", icon: PenLine },
  { id: "past", label: "Past Entries", icon: BookOpen },
  { id: "coach", label: "Reflection Coach", icon: HeartHandshake },
  { id: "insights", label: "AI Insights", icon: Compass },
  { id: "trends", label: "Trends", icon: TrendingUp },
  { id: "guided", label: "Guided Journaling", icon: Feather },
  { id: "growth", label: "Personal Growth", icon: Sprout },
];
const isJournalTab = (v: unknown): v is JournalTab => JOURNAL_TABS.some((t) => t.id === v);

interface ProfileRow { id: string; name: string; type: string }
type SaveState = "empty" | "dirty" | "saving" | "saved" | "error";
const STATUS: Record<SaveState, string> = {
  empty: "Nothing written yet", dirty: "Saving as you write", saving: "Saving…", saved: "Saved", error: "Couldn't save — will retry",
};

const shortDay = (day: string) => (parseLocalDate(day) ?? new Date()).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
const longDay = (day: string) => (parseLocalDate(day) ?? new Date()).toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });
const monthOf = (day: string) => (parseLocalDate(day) ?? new Date()).toLocaleDateString(undefined, { month: "long", year: "numeric" });

function Photo({ id, onRemove, armed }: { id: string; onRemove?: () => void; armed?: boolean }) {
  const blob = useDocumentBlobUrl(id, "image/jpeg");
  return (
    <div className="relative h-16 w-16 rounded-lg overflow-hidden border border-border bg-muted shrink-0" data-testid={`journal-photo-${id}`}>
      {blob.url ? (
        <button type="button" className="h-full w-full" onClick={() => hashNavigate(`/documents/${id}`)} aria-label="Open this photo" title="Open in Documents">
          <img src={blob.url} alt="Journal photo" className="h-full w-full object-cover" />
        </button>
      )
        : <div className="h-full w-full flex items-center justify-center text-[11px] text-muted-foreground">{blob.error ? "Couldn't load" : <Loader2 className="h-4 w-4 animate-spin" />}</div>}
      {onRemove && (
        <button type="button" onClick={onRemove} aria-label={armed ? "Tap again to remove this photo" : "Remove photo"}
          className={`absolute top-0.5 right-0.5 h-5 rounded-full text-[11px] px-1 flex items-center gap-0.5 ${armed ? "bg-destructive text-destructive-foreground" : "bg-background/85 text-foreground"}`}>
          <X className="h-3 w-3" />{armed ? "Remove?" : ""}
        </button>
      )}
    </div>
  );
}

/** A non-photo attachment: one compact row that opens it, with a two-tap remove. */
function FileRow({ id, onOpen, onRemove, armed }: { id: string; onOpen: () => void; onRemove: () => void; armed: boolean }) {
  const doc = useQuery<{ id: string; title?: string; name?: string; fileName?: string }>({ queryKey: [`/api/documents/${id}`] });
  const name = doc.data?.title || doc.data?.name || doc.data?.fileName || (doc.isError ? "Couldn't load this file" : "Attached file");
  return (
    <div className="flex items-center gap-2 h-9 pl-2 pr-1 rounded-lg border border-border bg-muted/30 min-w-0" data-testid={`journal-file-${id}`}>
      <FileText className="h-4 w-4 text-muted-foreground shrink-0" />
      <button type="button" onClick={onOpen} className="flex-1 min-w-0 text-left text-xs truncate hover:underline" title="Open in Documents">{name}</button>
      <button type="button" onClick={onRemove} aria-label={armed ? "Tap again to remove this file" : "Remove file"}
        className={`h-7 rounded-full text-[11px] px-2 flex items-center gap-0.5 shrink-0 ${armed ? "bg-destructive text-destructive-foreground" : "text-muted-foreground hover:bg-muted"}`}>
        <X className="h-3 w-3" />{armed ? "Remove?" : ""}
      </button>
    </div>
  );
}

export default function JournalWorkspacePage() {
  useEffect(() => { document.title = "Journal — Portol"; }, []);
  const { toast } = useToast();
  const { confirm, isArmed } = useConfirmArm();
  const today = getUserToday(BROWSER_TIMEZONE);

  // The timeline follows the app-wide profile scope, like the Journal page:
  // same key, same ?profileIds=. A scope hides other people's entries, so the
  // rail names it and offers the way out (Rule 4).
  const scope = useProfileScope();
  const profileParam = scope.selectedIds.length > 0 ? `?profileIds=${scope.selectedIds.join(",")}` : "";
  const entriesQuery = useQuery<JournalEntry[]>({
    queryKey: ["/api/journal", scope.mode, ...scope.selectedIds],
    queryFn: () => apiRequest("GET", `/api/journal${profileParam}`).then((r) => r.json()),
  });
  const profilesQuery = useQuery<ProfileRow[]>({ queryKey: ["/api/profiles"] });
  const entries = Array.isArray(entriesQuery.data) ? entriesQuery.data : [];
  const profiles = Array.isArray(profilesQuery.data) ? profilesQuery.data : [];
  const selfId = profiles.find((p) => p.type === "self")?.id;
  const writers = profiles.filter((p) => ["self", "person", "pet"].includes(p.type));

  const [entryId, setEntryId] = useState<string | null>(null);
  const [entryDate, setEntryDate] = useState(today);
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const [mood, setMood] = useState<MoodLevel | null>(null); // null = not picked: detected from the text
  const [labels, setLabels] = useState("");
  const [photos, setPhotos] = useState<string[]>([]);
  const [files, setFiles] = useState<string[]>([]);
  const [forProfileId, setForProfileId] = useState("");
  // How it felt, beyond the mood: energy is the entry's own column; stress and
  // the named emotions ride in its tags (shared/journal-feelings.ts).
  const [energy, setEnergy] = useState<number | null>(null);
  const [stress, setStress] = useState<number | null>(null);
  const [emotions, setEmotions] = useState<Emotion[]>([]);
  const [feelingsOpen, setFeelingsOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const remembered = useMemo(() => readLastOpened("journal"), []);
  const [tab, setTabState] = useState<JournalTab>(() => {
    const asked = new URLSearchParams(typeof window !== "undefined" ? (window.location.hash.split("?")[1] || "") : "").get("tab");
    return isJournalTab(asked) ? asked : isJournalTab(remembered.tab) ? remembered.tab : "new";
  });
  const setTab = useCallback((next: JournalTab) => { setTabState(next); rememberLastOpened("journal", { tab: next }); }, []);
  const draft = useDraftRecovery("journal");
  const { keep: keepDraft, clear: clearDraft, dismiss: dismissDraft } = draft;
  const [state, setState] = useState<SaveState>("empty");
  const [railOpen, setRailOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [reflection, setReflection] = useState<{ answer: string; entriesRead: number } | null>(null);
  const [reflecting, setReflecting] = useState(false);
  const textRef = useRef<HTMLTextAreaElement>(null);
  useAutoGrow(textRef, text);

  const latest = useRef({ entryId, entryDate, title, text, mood, labels, photos, files, forProfileId, energy, stress, emotions });
  latest.current = { entryId, entryDate, title, text, mood, labels, photos, files, forProfileId, energy, stress, emotions };
  type Snapshot = typeof latest.current;
  // One SITTING per entry on the page. Leaving it (New, another entry) hands
  // its last state to the save chain as a frozen snapshot and opens the next
  // page AT ONCE (owner, 2026-11-30: "pressing either button should
  // immediately open a blank journal entry without overwriting the previous
  // one"): a save still on its way can only ever write the entry it belongs
  // to, and its answer never moves the page that is open now.
  interface Sitting { id: string | null; dirty: boolean; titled: boolean; touched: boolean; frozen: Snapshot | null }
  const sit = useRef<Sitting>({ id: null, dirty: false, titled: false, touched: false, frozen: null });
  const chain = useRef<Promise<void>>(Promise.resolve());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const failing = useRef(new Set<Sitting>());
  const toastRef = useRef(toast);
  toastRef.current = toast;

  /** Save a sitting (the open page by default). `finish` also titles an untitled entry. */
  const saveNow = useCallback((finish = false, s: Sitting = sit.current, attempt = 0): Promise<void> => {
    if (s === sit.current && timer.current) { clearTimeout(timer.current); timer.current = null; }
    chain.current = chain.current.then(async () => {
      const isOpen = () => s === sit.current;
      const v = s.frozen ?? latest.current;
      if (!v.text.trim()) return; // an entry is its words
      // Only an entry written in this sitting is titled on the way out:
      // opening an old untitled entry and leaving writes nothing (Rule 3).
      const owesTitle = finish && s.touched && !v.title.trim() && !s.titled;
      if (!s.dirty && !owesTitle) return;
      s.dirty = false;
      if (isOpen()) setState("saving");
      const tags = journalTagsFor(v.labels.split(","), v.photos, v.files, feelingTags(v.stress, v.emotions));
      const titlePatch = v.title.trim() ? { title: v.title.trim() } : owesTitle ? { autoTitle: true } : {};
      try {
        let id = s.id;
        if (!id) {
          const r = await apiRequest("POST", "/api/journal", {
            content: v.text, ...(v.mood ? { mood: v.mood } : {}), tags, entryDate: v.entryDate, draft: true,
            ...(v.title.trim() ? { title: v.title.trim() } : {}),
            ...(v.energy ? { energy: v.energy } : {}),
            ...(v.forProfileId ? { linkedProfiles: [v.forProfileId] } : {}),
          });
          const row = await r.json();
          if (!row?.id) throw new Error("The entry was not saved.");
          id = String(row.id);
          s.id = id;
          if (isOpen()) { setEntryId(id); latest.current = { ...latest.current, entryId: id }; }
          if (owesTitle) await apiRequest("PATCH", `/api/journal/${id}`, { autoTitle: true });
        } else {
          await apiRequest("PATCH", `/api/journal/${id}`, { content: v.text, tags, mood: v.mood || detectMoodFromText(v.text), energy: v.energy ?? null, ...titlePatch });
        }
        if (v.title.trim() || owesTitle) s.titled = true;
        void invalidateDomain("journal");
        if (isOpen()) {
          setState(s.dirty ? "dirty" : "saved");
          // On the server now: the copy kept on this device is no longer needed.
          if (!s.dirty) clearDraft();
          rememberLastOpened("journal", { id });
        }
      } catch {
        s.dirty = true;
        if (isOpen()) { setState("error"); return; }
        // An entry already left behind is retried until it lands (it can no
        // longer be retried by typing), and leaving the journal waits for it.
        failing.current.add(s);
        if (attempt === 1) toastRef.current({ title: "Your previous entry isn't saved yet", description: "Portol keeps trying — stay on this page until it is.", variant: "destructive" });
        setTimeout(() => { void saveNow(finish, s, attempt + 1); }, Math.min(30_000, 2000 * 2 ** attempt));
        return;
      }
      failing.current.delete(s);
    });
    return chain.current;
  }, [clearDraft]);

  /** Something written is still not on the server (a failed save, or not written yet). */
  const pending = () => (sit.current.dirty && !!latest.current.text.trim()) || failing.current.size > 0;

  // AI Reflection (owner, 2026-11-30): optional, made only on a tap, from the
  // entry as SAVED — so the tap saves first — and kept beside the entry.
  const reflectionCtl = useJournalReflection({
    entryId, text,
    ensureSaved: async () => { const s = sit.current; await saveNow(true, s); return s.dirty ? null : s.id; },
  });

  const touch = useCallback(() => {
    sit.current.dirty = true;
    sit.current.touched = true;
    setState("dirty");
    // Kept on this device until the save lands (draft recovery).
    setTimeout(() => { const v = latest.current; keepDraft({ id: v.entryId, title: v.title, text: v.text }); }, 0);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => { void saveNow(); }, JOURNAL_AUTOSAVE_MS);
  }, [saveNow, keepDraft]);

  useEffect(() => () => { if (sit.current.dirty) void saveNow(true); }, [saveNow]);

  const open = async (e: JournalEntry | null) => {
    // The page that was open is saved in the background, from its own frozen
    // copy; the next page opens now.
    const prev = sit.current;
    prev.frozen = { ...latest.current };
    sit.current = { id: e?.id ?? null, dirty: false, titled: !!e?.title, touched: false, frozen: null };
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    const done = saveNow(true, prev);
    const next = {
      entryId: e?.id ?? null, entryDate: e ? String(e.date).slice(0, 10) : today, title: e?.title || "", text: e?.content || "",
      mood: e ? e.mood : null, labels: journalLabels(e?.tags).join(", "), photos: journalPhotoIds(e?.tags), files: journalFileIds(e?.tags),
      forProfileId: "", energy: e?.energy && e.energy >= 1 && e.energy <= 5 ? Math.round(e.energy) : null,
      stress: journalStress(e?.tags), emotions: journalEmotions(e?.tags),
    } as Snapshot;
    latest.current = next;
    setEntryId(next.entryId);
    setEntryDate(next.entryDate);
    setTitle(next.title);
    setText(next.text);
    setMood(next.mood);
    setLabels(next.labels);
    setPhotos(next.photos);
    setFiles(next.files);
    setForProfileId("");
    setEnergy(next.energy);
    setStress(next.stress);
    setEmotions(next.emotions);
    setHistoryOpen(false);
    setState(e ? "saved" : "empty");
    setReflection(null);
    setRailOpen(false);
    rememberLastOpened("journal", { id: e?.id ?? null });
    if (!e) textRef.current?.focus();
    return done;
  };
  /** The New Entry tab: once something is written, it starts a blank entry (owner, 2026-11-30); the one written is saved, not lost. */
  const pickTab = (next: JournalTab) => {
    setTab(next);
    if (next === "new" && latest.current.text.trim()) void open(null);
  };
  /** Open an entry on the writing tab (from a list, the calendar, an insight). */
  const openInEditor = (e: JournalEntry | null) => { setTab("new"); void open(e); };
  /** A guided prompt: a new page with the question on it. Nothing is saved until the writer writes. */
  const startFromPrompt = async (prompt: string) => {
    setTab("new");
    await open(null);
    setText(`${prompt}\n`);
    textRef.current?.focus();
  };
  /** Put back writing that was kept on this device and never reached the server. */
  const restoreDraft = async () => {
    const d = draft.leftover;
    if (!d) return;
    draft.taken();
    setTab("new");
    await open(d.id ? entries.find((e) => e.id === d.id) ?? null : null);
    if (d.title) setTitle(d.title);
    setText(d.text);
    touch();
  };
  /** The server restored an older version of the open entry: show it, already saved. */
  const showRestored = (row: any) => {
    sit.current.dirty = false;
    setText(String(row?.content ?? ""));
    setState("saved");
    setHistoryOpen(false);
    void invalidateDomain("journal");
  };
  const askCoach = async (turns: Array<{ role: "user" | "assistant"; content: string }>) => {
    const r = await apiRequest("POST", "/api/workspace/journal/coach", { messages: turns, draft: latest.current.text });
    const j = await r.json();
    if (typeof j?.answer !== "string" || !j.answer.trim()) throw new Error("The AI returned nothing.");
    const read = Number(j.entriesRead) || 0;
    const extra = [j.used?.wellness ? "your tracker readings" : "", j.used?.activity ? "your tasks and calendar" : ""].filter(Boolean);
    return {
      answer: j.answer,
      remembered: Array.isArray(j.remembered) ? j.remembered.map(String) : [],
      note: `${j.used?.pastEntries ? `Read ${read} of ${Math.max(read, Number(j.entriesTotal) || 0)} entries` : read ? "Read only the page you are writing" : "Past entries are switched off: read only this conversation"}${extra.length ? `, and ${extra.join(" and ")}` : ""}. Your entries are not changed.`,
    };
  };

  const remove = async () => {
    if (!entryId) return;
    try {
      sit.current.dirty = false;
      await apiRequest("DELETE", `/api/journal/${entryId}`);
      void invalidateDomain("journal");
      toast({ title: "Entry deleted" });
      sit.current = { id: null, dirty: false, titled: false, touched: false, frozen: null };
      setEntryId(null); latest.current = { ...latest.current, entryId: null, text: "" };
      setText(""); setTitle(""); setMood(null); setLabels(""); setPhotos([]); setFiles([]); setEntryDate(today); setState("empty");
      setEnergy(null); setStress(null); setEmotions([]); setHistoryOpen(false);
      rememberLastOpened("journal", { id: null });
    } catch (err) {
      toast({ title: "Couldn't delete the entry", description: aiErrorText(err), variant: "destructive" });
    }
  };

  /** Photos and files: each is saved to Documents, and the entry points at it. */
  const addFiles = async (picked: File[]) => {
    if (!text.trim()) { toast({ title: "Write something first", description: "An attachment belongs to an entry." }); return; }
    setAdding(true);
    try {
      for (const file of picked) {
        const isPhoto = file.type.startsWith("image/");
        const have = isPhoto ? latest.current.photos.length : latest.current.files.length;
        const max = isPhoto ? JOURNAL_MAX_PHOTOS : JOURNAL_MAX_FILES;
        if (have >= max) { toast({ title: `An entry holds up to ${max} ${isPhoto ? "photos" : "files"}`, variant: "destructive" }); continue; }
        if (file.size > JOURNAL_ATTACH_MAX_BYTES) { toast({ title: `${file.name || "That file"} is too large`, description: "Attachments can be up to 10 MB.", variant: "destructive" }); continue; }
        try {
          const data = await readFileAsDataUrl(file);
          const r = await apiRequest("POST", "/api/upload/save-only", {
            fileName: file.name || `journal-${entryDate}${isPhoto ? ".jpg" : ""}`, mimeType: file.type || "application/octet-stream", fileData: data,
          });
          const j = await r.json();
          if (!j?.documentId) throw new Error("The file was not saved.");
          const id = String(j.documentId);
          if (isPhoto) {
            const next = [...new Set([...latest.current.photos, id])];
            latest.current = { ...latest.current, photos: next };
            setPhotos(next);
          } else {
            const next = [...new Set([...latest.current.files, id])];
            latest.current = { ...latest.current, files: next };
            setFiles(next);
          }
          touch();
        } catch (err) {
          toast({ title: `Couldn't attach ${file.name || "that file"}`, description: aiErrorText(err), variant: "destructive" });
        }
      }
      void invalidateDomain("documents");
    } finally {
      setAdding(false);
    }
  };

  const ask = async (instruction: string) => {
    setReflecting(true);
    try {
      const r = await apiRequest("POST", "/api/workspace/journal/reflect", { instruction, draft: text });
      const j = await r.json();
      if (typeof j?.answer !== "string" || !j.answer.trim()) throw new Error("The AI returned nothing.");
      setReflection({ answer: j.answer, entriesRead: Number(j.entriesRead) || 0 });
    } catch (err) {
      toast({ title: "AI couldn't answer that", description: aiErrorText(err), variant: "destructive" });
    } finally {
      setReflecting(false);
    }
  };

  const sorted = useMemo(() => [...entries].sort((a, b) =>
    String(b.date).localeCompare(String(a.date)) || String(b.createdAt).localeCompare(String(a.createdAt))), [entries]);
  const months = useMemo(() => {
    const out: Array<{ month: string; rows: JournalEntry[] }> = [];
    for (const e of sorted) {
      const m = monthOf(String(e.date).slice(0, 10));
      if (out[out.length - 1]?.month === m) out[out.length - 1].rows.push(e); else out.push({ month: m, rows: [e] });
    }
    return out;
  }, [sorted]);
  // The last seven days, oldest first: the mood of the latest entry of each.
  const week = useMemo(() => Array.from({ length: 7 }, (_, i) => {
    const d = parseLocalDate(today) ?? new Date();
    d.setDate(d.getDate() - (6 - i));
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    return { day, entry: sorted.find((e) => String(e.date).slice(0, 10) === day) || null, label: d.toLocaleDateString(undefined, { weekday: "narrow" }) };
  }), [sorted, today]);
  const ownerOf = (e: JournalEntry): string | null => {
    const linked = e.linkedProfiles || [];
    if (linked.length === 0 || (selfId && linked.includes(selfId))) return null;
    return profiles.find((p) => linked.includes(p.id))?.name ?? null;
  };

  // Today's entry comes back when the journal is reopened (owner, 2026-11-25:
  // "automatic restoration of the last opened entry"). Only TODAY's: reopening
  // on an older day's page would put today's words into that day. A read —
  // opening writes nothing.
  const restoredLast = useRef(false);
  useEffect(() => {
    if (restoredLast.current || !entriesQuery.isSuccess) return;
    restoredLast.current = true;
    const e = remembered.id ? entries.find((x) => x.id === remembered.id) : null;
    if (e && String(e.date).slice(0, 10) === today && !latest.current.text.trim()) void open(e);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entriesQuery.isSuccess, entries]);
  // A kept draft the server already has is not an unsaved draft.
  useEffect(() => {
    const d = draft.leftover;
    if (d && entriesQuery.isSuccess && entries.some((e) => String(e.content || "").trim() === d.text.trim())) dismissDraft();
  }, [draft.leftover, entries, entriesQuery.isSuccess, dismissDraft]);

  const listState = { loading: entriesQuery.isLoading, failed: entriesQuery.isError, retry: () => void entriesQuery.refetch() };
  const scopeNotice = scope.isFiltered ? (
    <p className="text-[11px] text-muted-foreground" data-testid="journal-tab-scope-notice">
      Showing {scopeLabel(scope.selectedNames, scope.mode, scope.selectedIds.length)} only — other people's entries are hidden.{" "}
      <button type="button" className="underline" title="Changes the profile filter for the whole app" onClick={() => setFilterEveryone()}>Show everyone</button>
    </p>
  ) : undefined;
  const feelingSummary = [energy ? `Energy: ${LEVEL_LABELS[energy - 1]}` : "", stress ? `Stress: ${LEVEL_LABELS[stress - 1]}` : "", emotions.length ? emotions.join(", ") : ""].filter(Boolean).join(" · ");
  const levelRow = (label: string, value: number | null, set: (n: number | null) => void, testId: string) => (
    <div className="flex items-center gap-1.5 flex-wrap" role="group" aria-label={label}>
      <span className="text-[11px] text-muted-foreground w-12 shrink-0">{label}</span>
      {LEVEL_LABELS.map((name, i) => (
        <button key={name} type="button" aria-pressed={value === i + 1} onClick={() => { set(value === i + 1 ? null : i + 1); touch(); }}
          className="h-6 px-2 rounded-full border border-border text-[11px] whitespace-nowrap aria-pressed:bg-foreground aria-pressed:text-background aria-pressed:border-transparent text-muted-foreground"
          data-testid={`${testId}-${i + 1}`}>{name}</button>
      ))}
    </div>
  );

  const detected = text.trim() ? detectMoodFromText(text) : null;
  const shownMood = mood || detected;
  const accent = { "--accent-hsl": ACCENT } as React.CSSProperties;
  const chip = "ws-field h-7 rounded-full border border-border bg-background px-2.5 text-xs";

  const rail = (
    <div className="flex flex-col h-full min-h-0" style={accent}>
      <div className="p-3 shrink-0">
        <button type="button" onClick={() => void open(null)} className="w-full h-9 rounded-full text-sm font-semibold flex items-center justify-center gap-1.5 text-white"
          style={{ background: `hsl(${ACCENT})` }} data-testid="button-journal-new">
          <Plus className="h-4 w-4" /> New entry
        </button>
        <div className="mt-2.5 px-1" data-testid="journal-week">
          <p className="micro-label text-muted-foreground mb-1.5">This week</p>
          <div className="flex justify-between">
            {week.map((d) => {
              const cfg = d.entry ? MOOD_CONFIG[d.entry.mood] || MOOD_CONFIG.neutral : null;
              const Icon = cfg?.icon;
              return (
                <button key={d.day} type="button" disabled={!d.entry} onClick={() => d.entry && void open(d.entry)} title={d.entry ? `${longDay(d.day)} · ${cfg!.label}` : `${longDay(d.day)} · nothing written`}
                  className="flex flex-col items-center gap-0.5 disabled:opacity-60">
                  <span className={`h-7 w-7 rounded-full flex items-center justify-center ${cfg ? cfg.bg : "bg-muted"}`}>
                    {Icon ? <Icon className="h-3.5 w-3.5" style={{ color: cfg!.color }} /> : <span className="h-1.5 w-1.5 rounded-full bg-muted-foreground/40" />}
                  </span>
                  <span className={`text-[11px] ${d.day === today ? "font-bold text-foreground" : "text-muted-foreground"}`}>{d.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
      {scope.isFiltered && (
        <p className="px-4 pb-2 text-[11px] text-muted-foreground shrink-0" data-testid="journal-scope-notice">
          Showing {scopeLabel(scope.selectedNames, scope.mode, scope.selectedIds.length)} only — other people's entries are hidden.{" "}
          <button type="button" className="underline" title="Changes the profile filter for the whole app" onClick={() => setFilterEveryone()}>
            Show everyone
          </button>
        </p>
      )}
      <div className="flex-1 overflow-y-auto overscroll-contain px-3 pb-3" data-testid="journal-timeline">
        {entriesQuery.isLoading ? (
          <p className="p-2 text-xs text-muted-foreground flex items-center gap-2"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading your journal…</p>
        ) : entriesQuery.isError && entries.length === 0 ? (
          <div className="p-2 text-xs" data-testid="journal-timeline-error">
            <p className="text-destructive">Couldn't load your journal.</p>
            <button type="button" className="underline mt-1" onClick={() => entriesQuery.refetch()}>Retry</button>
          </div>
        ) : months.length === 0 ? (
          <p className="p-2 text-xs text-muted-foreground">
            {scope.isFiltered ? `No entries for ${scopeLabel(scope.selectedNames, scope.mode, scope.selectedIds.length)}.` : "Your entries will line up here, day by day."}
          </p>
        ) : months.map((m) => (
          <div key={m.month} className="mb-2.5">
            <p className="micro-label text-muted-foreground px-1 mb-1">{m.month}</p>
            <div className="relative pl-4 border-l border-border/70 ml-2 space-y-0.5">
              {m.rows.map((e) => {
                const cfg = MOOD_CONFIG[e.mood] || MOOD_CONFIG.neutral;
                const d = parseLocalDate(String(e.date).slice(0, 10)) ?? new Date();
                const who = ownerOf(e);
                const nPhotos = journalPhotoIds(e.tags).length;
                return (
                  <button key={e.id} type="button" onClick={() => void open(e)}
                    className={`relative w-full text-left rounded-lg px-2.5 py-1.5 border transition-colors ${e.id === entryId ? "bg-[hsl(var(--accent-hsl)/0.12)] border-[hsl(var(--accent-hsl)/0.6)]" : "border-transparent hover:bg-muted/60"}`}
                    data-testid={`journal-row-${e.id}`}>
                    <span className="absolute -left-[21px] top-3 h-2.5 w-2.5 rounded-full ring-2 ring-background" style={{ background: cfg.color }} />
                    <div className="flex items-baseline gap-2">
                      <span className="text-[11px] font-bold tabular-nums">{d.toLocaleDateString(undefined, { weekday: "short", day: "numeric" })}</span>
                      <span className="text-[11px]" style={{ color: cfg.color }}>{cfg.label}</span>
                      {nPhotos > 0 && <span className="text-[11px] text-muted-foreground ml-auto">{nPhotos} {nPhotos === 1 ? "photo" : "photos"}</span>}
                    </div>
                    <div className="text-sm font-medium truncate">{e.title || String(e.content || "").split("\n")[0].slice(0, 60) || "Untitled"}</div>
                    {who && <div className="text-[11px] text-muted-foreground">{who}'s journal</div>}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </div>
  );

  return (
    <WorkspaceShell
      kind="journal"
      status={STATUS[state]}
      unsaved={state === "dirty" || state === "error" || state === "saving"}
      title={<span className="text-sm font-semibold truncate block" title={longDay(entryDate)}>{shortDay(entryDate)}</span>}
      actions={tab === "new" ? (
        <button type="button" onClick={() => setRailOpen((v) => !v)} className="md:hidden h-8 px-2.5 rounded-full border border-border text-xs shrink-0" data-testid="button-journal-rail">
          {railOpen ? "Write" : `Entries (${entries.length})`}
        </button>
      ) : undefined}
      tabs={<WorkspaceTabs label="Journal sections" tabs={JOURNAL_TABS.map((t) => (t.id === "past" ? { ...t, badge: entries.length || null } : t))} active={tab} onPick={pickTab} />}
      banner={draft.leftover ? <DraftRecoveryBar draft={draft.leftover} onRestore={() => void restoreDraft()} onDiscard={draft.dismiss} /> : undefined}
      save={{
        state: state === "empty" ? "empty" : state,
        disabled: !text.trim(),
        onSave: async () => { await saveNow(true); return !pending(); },
      }}
      onClose={async () => { await saveNow(true); if (pending()) return false; leaveWorkspace(); }}
    >
      {tab === "past" && <PastEntries entries={entries} list={listState} today={today} onOpen={openInEditor} ownerOf={ownerOf} scopeNotice={scopeNotice} />}
      {tab === "coach" && (
        <AiConversation
          app="journal" testId="journal-coach" ask={askCoach} boundary={REFLECTION_BOUNDARY} memoryApp="journal"
          greet={({ name, since, memories }) => (since
            ? `${name ? `Hi ${name}. ` : "Hi. "}Good to see you again — we last talked ${since}.${memories ? " I remember what you've told me, so you don't have to start over." : ""} What's on your mind?`
            : `${name ? `Hi ${name}. ` : "Hi. "}I'm here to listen. Tell me what's on your mind — big or small — and we'll think it through together. I can look back through your journal with you, too.`)}
          intro="Talk through what is on your mind. I listen, reflect back what I hear, and can point to patterns across your own entries. This is private to your journal."
          suggestions={["How has my mindset changed over the past six months?", "What situations seem to cause me the most stress?", "What patterns do you notice in my journal entries?", "Help me untangle a worry", "Walk me through a calming exercise", "I have a hard conversation coming up"]}
          wrapUp={{ label: "Wrap up this session", message: "Let's wrap up for now. Can you sum up what we talked about, what stood out to you, and the one small thing I said I'd try?" }}
          onSaveReply={async (reply) => {
            // The person's own tap: the coach's words become a new entry of theirs, marked as a reflection.
            await apiRequest("POST", "/api/journal", { content: reply, entryDate: today, title: "Reflection with my coach", tags: ["reflection"] });
            void invalidateDomain("journal");
          }}
          placeholder="What is on your mind?"
        />
      )}
      {(tab === "insights" || tab === "growth") && (
        <JournalInsightsTab key={tab} focus={tab} entries={entries} list={listState} boundary={REFLECTION_BOUNDARY}
          onOpenDay={(day) => { const e = sorted.find((x) => String(x.date).slice(0, 10) === day); if (e) openInEditor(e); }} />
      )}
      {tab === "trends" && <JournalTrends entries={entries} list={listState} today={today} />}
      {tab === "guided" && <GuidedJournaling hasEntries={entries.length > 0} onUsePrompt={(p) => void startFromPrompt(p)} />}
      {/* The page stays mounted behind the other tabs: what is being written is never dropped by looking elsewhere. */}
      <div className={tab === "new" ? "flex-1 min-h-0 min-w-0 flex" : "hidden"} style={accent} data-testid="journal-editor-tab">
        <aside className={`${railOpen ? "flex" : "hidden"} md:flex flex-col w-full md:w-72 border-r border-border bg-muted/30 min-h-0`}>{rail}</aside>
        <div className={`${railOpen ? "hidden" : "flex"} md:flex flex-1 min-w-0 flex-col relative`}>
          <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden overscroll-contain" data-workspace-scroll>
            <div className="max-w-2xl mx-auto px-3 sm:px-5 pt-2 pb-6 min-h-full flex flex-col" data-testid="journal-page">
              {/* Options: whose journal, the day, new, attach, delete — one compact line. */}
              <div className="flex items-center gap-1.5 flex-wrap" data-testid="journal-options">
                {!entryId && writers.length > 1 && (
                  <select value={forProfileId} onChange={(e) => setForProfileId(e.target.value)} aria-label="Whose journal this entry is for"
                    className={`${chip} max-w-[10rem] px-2`} data-testid="select-journal-for">
                    {writers.map((p) => <option key={p.id} value={p.type === "self" ? "" : p.id}>{p.type === "self" ? "My journal" : `${p.name}'s journal`}</option>)}
                  </select>
                )}
                <input type="date" value={entryDate} max={today} disabled={!!entryId}
                  onChange={(e) => { if (e.target.value && e.target.value <= today) setEntryDate(e.target.value); }}
                  title={entryId ? "The day cannot move once the entry is saved" : "The day this entry is about"}
                  aria-label="Entry date" className={`${chip} disabled:opacity-60`} data-testid="input-journal-date" />
                <AttachMenu onFiles={(f) => void addFiles(f)} busy={adding} disabled={!text.trim()} disabledTitle="Write something first — an attachment belongs to an entry" testId="journal-attach" />
                <DictateButton testId="button-journal-dictate" onText={(spoken) => { setText((t) => (t.trim() ? `${t.replace(/\s+$/, "")} ${spoken}` : spoken)); touch(); }} />
                {entryId && (
                  <button type="button" onClick={async () => { await saveNow(); setHistoryOpen((v) => !v); }} aria-pressed={historyOpen} title="Earlier versions of this entry"
                    className="h-7 px-2 rounded-full border border-border text-xs flex items-center gap-1 text-muted-foreground hover:text-foreground aria-pressed:bg-muted shrink-0" data-testid="button-journal-history">
                    <History className="h-3.5 w-3.5" /> History
                  </button>
                )}
                <div className="flex-1" />
                {(entryId || text.trim()) && <JournalReflectionButton ctl={reflectionCtl} />}
                {(entryId || text.trim()) && (
                  <button type="button" onClick={() => void open(null)} className="h-7 px-2 rounded-full text-xs flex items-center gap-1 text-muted-foreground hover:text-foreground" data-testid="button-journal-done" title="Save this entry and start a new one">
                    <Plus className="h-3.5 w-3.5" /> New
                  </button>
                )}
                {entryId && (
                  <button type="button" onClick={() => confirm("delete", () => void remove())}
                    className={`h-7 px-2 rounded-full text-xs flex items-center gap-1 ${isArmed("delete") ? "bg-destructive text-destructive-foreground" : "text-muted-foreground hover:text-foreground"}`}
                    aria-label={isArmed("delete") ? "Tap again to delete this entry" : "Delete this entry"}
                    data-testid="button-journal-delete">
                    <Trash2 className="h-3.5 w-3.5" /> {isArmed("delete") ? "Tap again" : ""}
                  </button>
                )}
              </div>

              {/* How you feel: small, single-line chips that wrap. */}
              <div className="mt-2" data-testid="journal-moods">
                <div className="flex gap-1 flex-wrap">
                  {MOODS.map((m) => {
                    const cfg = MOOD_CONFIG[m];
                    const Icon = cfg.icon;
                    const active = shownMood === m;
                    return (
                      <button key={m} type="button" aria-pressed={mood === m}
                        onClick={() => { setMood(mood === m ? null : m); touch(); }}
                        className={`h-6 px-2 rounded-full border text-[11px] leading-none whitespace-nowrap flex items-center gap-1 transition-colors ${active ? "border-transparent text-white" : "border-border text-muted-foreground hover:text-foreground"}`}
                        style={active ? { background: cfg.color, opacity: mood === m ? 1 : 0.7 } : undefined}
                        data-testid={`button-mood-${m}`}>
                        <Icon className="h-3 w-3" /> {cfg.label}
                      </button>
                    );
                  })}
                </div>
                <p className="text-[11px] text-muted-foreground mt-1 truncate" data-testid="journal-mood-source">
                  {mood ? <>You picked {MOOD_CONFIG[mood].label}. Tap it again to have it detected.</>
                    : detected ? <>Detected from your writing: {MOOD_CONFIG[detected].label}. Tap a mood to choose.</>
                    : <>Mood is optional — detected from what you write if you don't pick.</>}
                </p>
              </div>

              {/* Energy, stress and named emotions: one line until opened. */}
              <div className="mt-1.5" data-testid="journal-feelings">
                <button type="button" onClick={() => setFeelingsOpen((v) => !v)} aria-expanded={feelingsOpen}
                  className="text-[11px] text-left w-full truncate text-muted-foreground hover:text-foreground" data-testid="button-journal-feelings">
                  <span className="underline">{feelingsOpen ? "Hide" : feelingSummary ? "Change" : "Add"} energy, stress and emotions</span>
                  {feelingSummary ? <span className="ml-1.5 text-foreground">{feelingSummary}</span> : <span className="ml-1.5">(optional)</span>}
                </button>
                {feelingsOpen && (
                  <div className="mt-1.5 space-y-1.5 bubble p-2.5">
                    {levelRow("Energy", energy, setEnergy, "button-energy")}
                    {levelRow("Stress", stress, setStress, "button-stress")}
                    <div className="flex items-start gap-1.5" role="group" aria-label="Emotions">
                      <span className="text-[11px] text-muted-foreground w-12 shrink-0 pt-1">Felt</span>
                      <div className="flex gap-1 flex-wrap">
                        {EMOTIONS.map((emo) => (
                          <button key={emo} type="button" aria-pressed={emotions.includes(emo)}
                            onClick={() => { setEmotions((list) => (list.includes(emo) ? list.filter((x) => x !== emo) : [...list, emo].slice(0, 6))); touch(); }}
                            className="h-6 px-2 rounded-full border border-border text-[11px] capitalize aria-pressed:bg-[hsl(var(--accent-hsl))] aria-pressed:text-white aria-pressed:border-transparent text-muted-foreground"
                            data-testid={`button-emotion-${emo}`}>{emo}</button>
                        ))}
                      </div>
                    </div>
                    <p className="text-[11px] text-muted-foreground">Tap a choice again to take it off. Up to six emotions. These feed the Trends tab.</p>
                  </div>
                )}
              </div>
              {/* Tags sit with the other options, above the writing: nothing comes after the page. */}
              <input value={labels} onChange={(e) => { setLabels(e.target.value); touch(); }} placeholder="Tags, comma separated (optional)" aria-label="Tags"
                className="ws-field mt-1.5 w-full bg-transparent text-[12px] py-0.5 outline-none placeholder:text-muted-foreground/40" data-testid="input-journal-tags" />
              {historyOpen && entryId && (
                <div className="mt-2 bubble p-3" data-testid="journal-history">
                  <VersionHistory kind="journal" id={entryId} onRestored={showRestored} />
                </div>
              )}

              {/* The page: a title, then the writing — one continuous sheet with
                  no end: it grows with the text, and there is always blank paper
                  under the last line (owner, 2026-11-29: "there's a bottom. It
                  should be endless"). */}
              <input value={title} onChange={(e) => { setTitle(e.target.value); touch(); }} placeholder="Title (optional)"
                aria-label="Entry title" maxLength={120}
                className="mt-2 w-full bg-transparent text-lg font-semibold outline-none placeholder:text-muted-foreground/50 border-b border-border/50 pb-1" data-testid="input-journal-title" />
              {!text.trim() && (
                <div className="flex gap-1.5 overflow-x-auto py-2 -mx-3 px-3 sm:mx-0 sm:px-0" data-swipe-ignore data-testid="journal-prompts">
                  {JOURNAL_PROMPTS.map((prompt) => (
                    <button key={prompt} type="button"
                      onClick={() => { setText((t) => (t.trim() ? `${t.replace(/\s+$/, "")}\n\n${prompt}\n` : `${prompt}\n`)); touch(); textRef.current?.focus(); }}
                      className="shrink-0 h-6 px-2 rounded-full text-[11px] whitespace-nowrap border border-[hsl(var(--accent-hsl)/0.35)] text-[hsl(var(--accent-hsl))] hover:bg-[hsl(var(--accent-hsl)/0.1)]">
                      {prompt}
                    </button>
                  ))}
                </div>
              )}
              <textarea ref={textRef} value={text} onChange={(e) => { setText(e.target.value); touch(); }}
                placeholder="Whatever is on your mind…" aria-label="Journal entry" rows={8}
                className={`workspace-writing block w-full mt-2 bg-transparent text-base leading-7 outline-none resize-none overflow-hidden placeholder:text-muted-foreground/40 ${reflectionCtl.visible ? "min-h-[30vh] pb-2" : "flex-[1_0_auto] min-h-[70vh] pb-[40vh]"}`}
                data-testid="input-journal-free-text" />
              {/* The reflection the person chose to attach, directly under the
                  entry; the blank paper continues below it. */}
              <JournalReflectionSection ctl={reflectionCtl} />

              {/* Attachments: small thumbnails and file rows. */}
              {(photos.length > 0 || files.length > 0) && (
                <div className="mt-3 pt-2 border-t border-border/60 space-y-1.5" data-testid="journal-photos">
                  {photos.length > 0 && (
                    <div className="flex gap-1.5 flex-wrap">
                      {photos.map((id) => (
                        <Photo key={id} id={id} armed={isArmed(`photo:${id}`)}
                          onRemove={() => confirm(`photo:${id}`, () => { const next = latest.current.photos.filter((x) => x !== id); latest.current = { ...latest.current, photos: next }; setPhotos(next); touch(); })} />
                      ))}
                    </div>
                  )}
                  {files.map((id) => (
                    <FileRow key={id} id={id} armed={isArmed(`file:${id}`)}
                      onOpen={async () => { await saveNow(); hashNavigate(`/documents/${id}`); }}
                      onRemove={() => confirm(`file:${id}`, () => { const next = latest.current.files.filter((x) => x !== id); latest.current = { ...latest.current, files: next }; setFiles(next); touch(); })} />
                  ))}
                </div>
              )}
              {reflectionCtl.visible && <div aria-hidden className="h-[40vh] shrink-0" data-testid="journal-blank-paper" />}
            </div>
          </div>
          {reflection && (
            <div className="border-t border-border bg-card px-3 py-2 shrink-0 max-h-[35%] overflow-y-auto overscroll-contain" data-testid="journal-ai-answer">
              <p className="text-[11px] font-semibold mb-1">From your journal · {reflection.entriesRead} {reflection.entriesRead === 1 ? "entry" : "entries"} read · your entries are not changed</p>
              <p className="text-sm whitespace-pre-wrap">{reflection.answer}</p>
              <button type="button" className="mt-1.5 h-7 px-3 rounded-full border border-border text-xs" onClick={() => setReflection(null)}>Close</button>
            </div>
          )}
          <WorkspaceAiBar
            placeholder="Ask AI about your journal…"
            busy={reflecting}
            onAsk={(i) => void ask(i)}
            suggestions={["Summarize today", "Summarize my last week", "What themes keep coming up?", "How has my mood been lately?"]}
            testId="journal-ai"
          />
        </div>
      </div>
    </WorkspaceShell>
  );
}
