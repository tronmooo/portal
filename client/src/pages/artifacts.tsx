import { deleteRequestFor } from "@/components/artifacts/artifact-delete";
import { useEffect, useMemo, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { apiRequest } from "@/lib/queryClient";
import { invalidateDomains } from "@/lib/cache-bus";
import { formatListDate } from "@/lib/format";
import { hashNavigate } from "@/lib/hashNavigate";
import { userVisibleTags } from "@shared/system-tags";
import { libraryPurposeOf } from "@shared/domain/documents-artifacts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { EmptyState } from "@/components/ui/empty-state";
import { SmartFillTrigger } from "@/components/SmartFillTrigger";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel,
  DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { MultiProfileFilter } from "@/components/MultiProfileFilter";
import { SectionErrorBoundary } from "@/components/ErrorBoundary";
import { useProfileScope } from "@/hooks/useProfileScope";
import { passesProfileFilter } from "@shared/profile-filter";
import { useProfileFilterCtx } from "@/hooks/useProfileFilterCtx";
import {
  Archive, FileText, Brain, Camera, Layers, StickyNote, BarChart3, ListChecks, Folder, Search, X, Star, Tag, Trash2, Plus, LayoutGrid, List as ListIcon, Image as ImageIcon, ChevronDown, Sparkles, Table2,
} from "lucide-react";
import type { Artifact } from "@shared/schema";
import type { Document } from "@shared/schema";
import type { Profile } from "@shared/schema";
import { documentFormatLabel } from "@shared/document-file";
import { previewForContent, prefetchMermaid, tryParseChartSpec } from "@/components/artifacts/ArtifactContent";
import { ArtifactViewer } from "@/components/artifacts/ArtifactViewer";
import { chartThumbData } from "@/components/artifacts/ArtifactThumb";
import { artifactKind, displayTypeOf } from "@/components/artifacts/artifact-kinds";
import {
  ArtifactCard, DOC_TYPE_GROUPS, documentToUnified, getDocGroup, kindKeyOf,
  type CardActions, type UnifiedArtifact,
} from "@/components/artifacts/ArtifactCard";


/** The kind a card is drawn as: an artifact's own type, or document / scan. */


// ─── Filter tabs ─────────────────────────────────────────────
// Journal entries live on their own page and don't belong in this list.
// Documents + AI Outputs partition All; the others are narrower cuts.
type FilterTab = "all" | "documents" | "ai_reports" | "notes" | "charts" | "checklists" | "scans" | "starred";

const FILTER_TABS: { key: FilterTab; label: string; icon: React.ElementType }[] = [
  { key: "all",        label: "All",        icon: LayoutGrid },
  { key: "documents",  label: "Documents",  icon: FileText },
  { key: "ai_reports", label: "AI Outputs", icon: Brain },
  { key: "notes",      label: "Notes",      icon: StickyNote },
  { key: "charts",     label: "Charts",     icon: BarChart3 },
  { key: "checklists", label: "Checklists", icon: ListChecks },
  { key: "scans",      label: "Scans",      icon: Camera },
  { key: "starred",    label: "Starred",    icon: Star },
];

/** The type filter a link asks for: `/artifacts?type=documents` (Settings →
 *  Documents opens the list already filtered). The URL is the only place this
 *  filter is read from — it is never stored (Rule 4), and a chip tap changes
 *  the view only. The hash router keeps the query inside the location
 *  ("/artifacts?type=documents"); the hash itself is read as a fallback. */
export function typeFilterFromLocation(location: string): FilterTab | null {
  const readType = (q: string): FilterTab | null => {
    const t = new URLSearchParams(q).get("type");
    return t && FILTER_TABS.some(f => f.key === t) ? (t as FilterTab) : null;
  };
  try {
    const q = location.includes("?") ? location.split("?")[1] : "";
    if (q) return readType(q);
    if (typeof window !== "undefined") {
      const hash = window.location.hash || "";
      const hq = hash.includes("?") ? hash.split("?")[1] : "";
      if (hq) return readType(hq);
    }
  } catch { /* malformed query: no filter */ }
  return null;
}


// ─── Date formatting ─────────────────────────────────────────
function formatDate(dateStr: string) {
  // Calendar-day relative label (lib/format): the rolling-24h version called
  // an 11 PM save "Today" at 1 AM the next morning.
  if (!dateStr) return "";
  if (isNaN(new Date(dateStr).getTime())) return dateStr;
  return formatListDate(dateStr);
}



// ─── View + sort (per-device conveniences; neither hides a row) ─────────────
type ViewMode = "grid" | "list" | "gallery";
type SortMode = "recent" | "oldest" | "az" | "starred";
const SORT_LABELS: Record<SortMode, string> = { recent: "Recent", oldest: "Oldest", az: "A–Z", starred: "Starred first" };
function readPref<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
  } catch { return fallback; }
}
function writePref(key: string, v: string) { try { localStorage.setItem(key, v); } catch { /* private mode */ } }


// ─── List view: a table grouped by person ───────────────────
// The owner's design (2026-11-30, replacing the 2026-11-26 preview rows):
// the dashboard's Documents list — one card per person (initials, name,
// "N items"), then spreadsheet rows: icon · name · TYPE badge · date · delete.
// Whose it is: the first linked owner; an item with no owner is the account
// holder's, as the Documents list files it.

/** "Today, 4:42 PM" · "Yesterday, 2:16 PM" · "Sep 1, 10:24 AM" (year when not this year). */
export function rowWhen(dateStr: string, now: Date = new Date()): string {
  const d = new Date(dateStr);
  if (!dateStr || isNaN(d.getTime())) return "";
  const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(now) - day(d)) / 86400000);
  if (diff === 0) return `Today, ${time}`;
  if (diff === 1) return `Yesterday, ${time}`;
  const opts: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" };
  if (d.getFullYear() !== now.getFullYear()) opts.year = "numeric";
  return `${d.toLocaleDateString(undefined, opts)}, ${time}`;
}

/** "Document · PDF" · "Scan" · "AI Note" — what the row is, in the design's words. */
export function rowKindLine(item: UnifiedArtifact): string {
  if (!item.isArtifact) {
    if (item.type === "scan") return "Scan";
    const fmt = documentFormatLabel(item.source as any);
    return fmt ? `Document · ${fmt}` : "Document";
  }
  const label = artifactKind(kindKeyOf(item)).label;
  const src = item.source?.source;
  return src === "chat" || src === "ai" ? `AI ${label}` : label;
}

/** A stable hue per person, so the same name keeps its colour. */
function hueForName(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  const raw = h % 320;
  return raw < 60 ? raw : raw + 30; // skip the muddy yellow-green band
}

/** The row's TYPE badge: a document's own type ("insurance_card"), else the artifact's kind. */
export function rowTypeLabel(item: UnifiedArtifact): string {
  if (!item.isArtifact) return String((item.source as any)?.type || (item.type === "scan" ? "scan" : "document"));
  return artifactKind(kindKeyOf(item)).label;
}

export interface OwnerGroup { name: string; items: UnifiedArtifact[] }

/** Rows grouped by owner, in the order given; the account holder first, "Unassigned" last. */
export function groupByOwner(items: UnifiedArtifact[], selfName: string | null): OwnerGroup[] {
  const map = new Map<string, UnifiedArtifact[]>();
  for (const item of items) {
    const name = item.owners[0] || selfName || "Unassigned";
    if (!map.has(name)) map.set(name, []);
    map.get(name)!.push(item);
  }
  return Array.from(map.entries())
    .map(([name, rows]) => ({ name, items: rows }))
    .sort((a, b) => {
      if (selfName && a.name === selfName) return -1;
      if (selfName && b.name === selfName) return 1;
      if (a.name === "Unassigned") return 1;
      if (b.name === "Unassigned") return -1;
      return a.name.localeCompare(b.name);
    });
}

function rowDate(dateStr: string): string {
  const d = new Date(dateStr);
  return !dateStr || isNaN(d.getTime()) ? "" : d.toLocaleDateString();
}

function ArtifactListTable({ items, actions, selfName }: { items: UnifiedArtifact[]; actions: CardActions; selfName: string | null }) {
  const groups = groupByOwner(items, selfName);
  const initials = (name: string) => name.split(/\s+/).slice(0, 2).map(w => w[0]?.toUpperCase() || "").join("") || "?";
  return (
    <div className="space-y-3" data-testid="artifacts-list-view">
      {groups.map(group => {
        const accent = group.name === "Unassigned" ? "220 10% 55%" : `${hueForName(group.name)} 65% 62%`;
        return (
          <div
            key={group.name}
            className="bubble overflow-hidden !rounded-2xl"
            style={{ borderColor: `hsl(${accent} / 0.35)` }}
            data-testid={`artifacts-list-group-${group.name}`}
          >
            <div
              className="flex items-center gap-2.5 px-3 py-2.5 border-b border-border/40"
              style={{ background: `linear-gradient(135deg, hsl(${accent} / 0.16) 0%, hsl(${accent} / 0.04) 100%)` }}
            >
              <div
                className="w-8 h-8 rounded-full flex items-center justify-center text-[11px] font-bold shrink-0"
                style={{ backgroundColor: `hsl(${accent} / 0.22)`, color: `hsl(${accent})`, border: `1px solid hsl(${accent} / 0.4)` }}
              >
                {initials(group.name)}
              </div>
              <p className="flex-1 min-w-0 text-sm sm:text-base font-bold truncate" style={{ color: `hsl(${accent})` }}>{group.name}</p>
              <span
                className="text-[11px] font-bold px-2 py-0.5 rounded-full shrink-0"
                style={{ backgroundColor: `hsl(${accent} / 0.18)`, color: `hsl(${accent})` }}
              >
                {group.items.length} {group.items.length === 1 ? "item" : "items"}
              </span>
            </div>
            <div className="micro-label grid grid-cols-[24px_minmax(0,1fr)_76px_28px] sm:grid-cols-[24px_minmax(0,1fr)_auto_88px_28px] items-center gap-2 px-3 py-1.5 border-b border-border/40 text-muted-foreground">
              <span />
              <span>Name</span>
              <span className="hidden sm:block text-right">Type</span>
              <span className="text-right">Date</span>
              <span />
            </div>
            {group.items.map(item => {
              const kind = artifactKind(kindKeyOf(item));
              const Icon = kind.icon;
              const type = rowTypeLabel(item);
              return (
                <div
                  key={`${item.type}-${item.id}`}
                  role="button"
                  tabIndex={0}
                  aria-label={`Open ${item.title}`}
                  title={[rowKindLine(item), rowWhen(item.date)].filter(Boolean).join(" · ")}
                  className="grid grid-cols-[24px_minmax(0,1fr)_76px_28px] sm:grid-cols-[24px_minmax(0,1fr)_auto_88px_28px] items-center gap-2 px-3 py-1.5 sm:py-2 border-b border-border/20 last:border-b-0 cursor-pointer hover:bg-muted/40 transition-colors"
                  onClick={() => actions.onOpen(item)}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); actions.onOpen(item); }
                  }}
                  data-testid={`artifact-card-${item.id}`}
                >
                  <span className="w-6 h-6 rounded-md flex items-center justify-center bg-muted/50 text-muted-foreground">
                    <Icon className="h-3.5 w-3.5" />
                  </span>
                  <div className="min-w-0">
                    <p className="text-[13px] sm:text-sm font-medium text-foreground truncate leading-tight">
                      {item.pinned && <Star className="inline h-3 w-3 mr-1 -mt-0.5 fill-amber-400 text-amber-400" aria-label="Starred" />}
                      {item.title}
                    </p>
                    <p className="sm:hidden micro-label text-muted-foreground truncate" data-testid={`artifact-row-type-m-${item.id}`}>{type}</p>
                  </div>
                  <span
                    className="hidden sm:inline-block justify-self-end max-w-[14rem] truncate micro-label px-2 py-0.5 rounded-md bg-muted/60 text-muted-foreground"
                    data-testid={`artifact-row-type-${item.id}`}
                  >
                    {type}
                  </span>
                  <span className="text-[13px] sm:text-sm font-semibold tabular-nums text-foreground text-right truncate" data-testid={`artifact-row-date-${item.id}`}>{rowDate(item.date)}</span>
                  <button
                    type="button"
                    onClick={(e) => { e.stopPropagation(); actions.onDelete(item); }}
                    className="w-7 h-7 rounded-md flex items-center justify-center text-muted-foreground/70 hover:text-destructive hover:bg-destructive/10 transition-colors"
                    aria-label={`Delete ${item.title}`}
                    title="Delete"
                    data-testid={`button-row-delete-${item.id}`}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}

function CardsView({ items, view, actions, selfName }: { items: UnifiedArtifact[]; view: ViewMode; actions: CardActions; selfName: string | null }) {
  if (view === "list") return <ArtifactListTable items={items} actions={actions} selfName={selfName} />;
  return (
    <div className={view === "gallery" ? "grid gap-3 sm:grid-cols-2" : "grid gap-3 grid-cols-2 lg:grid-cols-3 xl:grid-cols-4"}>
      {items.map(item => <ArtifactCard key={`${item.type}-${item.id}`} item={item} actions={actions} large={view === "gallery"} />)}
    </div>
  );
}

// ─── Main page ───────────────────────────────────────────────
export default function ArtifactsPage() {
  useEffect(() => { document.title = "Artifacts — Portol"; }, []);

  const [search, setSearch] = useState("");
  const [location] = useLocation();
  const linkedType = typeFilterFromLocation(location);
  const [activeTab, setActiveTab] = useState<FilterTab>(() => linkedType ?? "all");
  // A fresh link to the already-open page (?type=…) moves the chip too.
  useEffect(() => { if (linkedType) setActiveTab(linkedType); }, [linkedType]);
  const [selectedArtifact, setSelectedArtifact] = useState<UnifiedArtifact | null>(null);
  const [view, setView] = useState<ViewMode>(() => readPref("portol_artifacts_view", ["grid", "list", "gallery"] as const, "grid"));
  const [sort, setSort] = useState<SortMode>(() => readPref("portol_artifacts_sort", ["recent", "oldest", "az", "starred"] as const, "recent"));

  // Doc/sheet artifacts open in their editor; uploaded documents in the
  // document page; everything else in the full-screen viewer.
  const handleSelect = (item: UnifiedArtifact) => {
    if (!item.isArtifact) { hashNavigate(`/documents/${item.id}`); return; }
    const t = item.source?.type;
    if (t === "doc" || t === "sheet") { hashNavigate(`/editor/${item.id}`); return; }
    setSelectedArtifact(item);
  };

  // Profile filter — single source of truth, read reactively.
  const { mode: filterMode, selectedIds: filterIds } = useProfileScope();

  // Wave 8: tag filter (acts as virtual folders).
  const [activeTag, setActiveTag] = useState<string | null>(null);

  // Star (pin) mutation. Optimistic update against the artifacts cache.
  const qc = useQueryClient();
  const pinMut = useMutation({
    mutationFn: async ({ id, pinned }: { id: string; pinned: boolean }) => {
      const res = await apiRequest("PATCH", `/api/artifacts/${id}`, { pinned });
      return res.json();
    },
    onMutate: async ({ id, pinned }) => {
      await qc.cancelQueries({ queryKey: ["/api/artifacts"] });
      const prev = qc.getQueryData<Artifact[]>(["/api/artifacts"]);
      qc.setQueryData<Artifact[]>(["/api/artifacts"], (old) =>
        old ? old.map(a => a.id === id ? { ...a, pinned } : a) : old
      );
      return { prev };
    },
    onError: (_err, _vars, ctx) => {
      if (ctx?.prev) qc.setQueryData(["/api/artifacts"], ctx.prev);
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ["/api/artifacts"] });
    },
  });

  // Wave 17.1: delete mutation. Routes to the right endpoint based on whether
  // the row is an Artifact (notes/AI reports/docs/sheets/checklists) or a
  // legacy Document/scan.
  const deleteMut = useMutation({
    mutationFn: async (item: UnifiedArtifact) => {
      const { method, url } = deleteRequestFor(item);
      await apiRequest(method, url);
      return item;
    },
    onMutate: async (item) => {
      const key = item.isArtifact ? ["/api/artifacts"] : ["/api/documents"];
      await qc.cancelQueries({ queryKey: key });
      const prev = qc.getQueryData<any[]>(key);
      qc.setQueryData<any[]>(key, (old) => old ? old.filter(a => a.id !== item.id) : old);
      return { prev, key };
    },
    onError: (_err, _item, ctx) => {
      if (ctx?.prev && ctx?.key) qc.setQueryData(ctx.key, ctx.prev);
    },
    onSettled: (_d, _e, item) => {
      // Whole domain: a deleted document must also leave the owner's Info tab
      // embed, the calendar/date-rules and the bell; the dashboard widgets
      // read /api/dashboard-enhanced.
      void invalidateDomains(item?.isArtifact ? "artifacts" : "documents", "dashboard");
    },
    onSuccess: () => { setPendingDelete(null); },
  });
  // Controlled AlertDialog state — replaces window.confirm() so rapid double
  // clicks can’t race past the modal and trigger two deletes (Rule 8).
  const [pendingDelete, setPendingDelete] = useState<UnifiedArtifact | null>(null);

  const actions: CardActions = {
    onOpen: handleSelect,
    onTogglePin: (item) => { if (item.isArtifact) pinMut.mutate({ id: item.id, pinned: !item.pinned }); },
    onDelete: (item) => { deleteMut.reset(); setPendingDelete(item); },
  };

  // Fetch all three data sources in parallel
  const { data: documents = [], isLoading: docsLoading, isError: docsFailed, refetch: refetchDocs, data: documentsData } = useQuery<Document[]>({
    queryKey: ["/api/documents"],
    queryFn: () => apiRequest("GET", "/api/documents").then(r => r.json()),
  });

  // Journal entries deliberately NOT fetched here — they have their own page.
  const { data: artifacts = [], isLoading: artifactsLoading, isError: artifactsFailed, refetch: refetchArtifacts, data: artifactsData } = useQuery<Artifact[]>({
    queryKey: ["/api/artifacts"],
    queryFn: () => apiRequest("GET", "/api/artifacts").then(r => r.json()),
  });
  // Warm the mermaid chunk in the background so opening a diagram is instant —
  // but only when there is a diagram to open. Evaluating the 624KB chunk on
  // every visit was a 345ms main-thread stall on a page with no mermaid
  // artifact at all.
  const hasMermaid = Array.isArray(artifacts) && artifacts.some((a: any) => a?.type === "mermaid");
  useEffect(() => { if (hasMermaid) prefetchMermaid(); }, [hasMermaid]);


  // Fetch profiles for name resolution
  const { data: profiles = [] } = useQuery<Profile[]>({
    queryKey: ["/api/profiles"],
    queryFn: () => apiRequest("GET", "/api/profiles").then(r => r.json()),
  });
  // Co-ownership widens a person's scope to the assets they co-own (shared/profile-filter).
  const scopeCtx = useProfileFilterCtx(filterIds, profiles);

  const selfName = useMemo(() => profiles.find(p => p.type === "self")?.name ?? null, [profiles]);
  const profileMap = useMemo(() => {
    const map: Record<string, string> = {};
    profiles.forEach(p => { map[p.id] = p.name; });
    return map;
  }, [profiles]);

  // BUG-14: every linked owner's name, in link order (unknown ids skipped).
  const resolveOwners = (linkedProfiles?: string[] | null): string[] => {
    if (!Array.isArray(linkedProfiles)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const id of linkedProfiles) {
      const name = profileMap[id];
      if (name && !seen.has(name)) { seen.add(name); out.push(name); }
    }
    return out;
  };
  const resolveProfile = (linkedProfiles?: string[] | null) => resolveOwners(linkedProfiles)[0] || "";

  // Merge all into unified list
  const allItems = useMemo(() => {
    const items: UnifiedArtifact[] = [
      ...documents
        .filter(d => !d.deletedAt)
        .map(d => documentToUnified(d, resolveOwners)),
      ...artifacts.map(a => ({
        id: a.id,
        title: a.title,
        // Documents are UPLOADED source files; artifacts are created outputs
        // (shared/domain/documents-artifacts). A generated doc or sheet is an
        // artifact and lists under Artifacts, never beside a scanned policy.
        type: (libraryPurposeOf(a as any) === "document" ? "document" : "ai_report") as "document" | "ai_report",
        typeLabel: artifactKind(displayTypeOf(a)).label,
        date: a.updatedAt || a.createdAt,
        preview: a.type === "doc"
          ? (a.content?.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 100) || "")
          : a.type === "sheet"
            ? `${a.sheetData?.rows ?? 0} × ${a.sheetData?.cols ?? 0} grid`
            : a.type === "checklist" && a.items?.length > 0
              ? `${a.items.filter(i => i.checked).length} of ${a.items.length} done · ${a.items.map(i => i.text).join(", ")}`.slice(0, 100)
              : a.type === "html" ? "Interactive — opens and runs full screen"
              : a.type === "svg" ? "Graphic — opens full size"
              : a.type === "mermaid" ? "Diagram — opens full size"
              : a.type === "chart" && !tryParseChartSpec(a.content || "")
                ? (() => { const c = chartThumbData(a); return c ? `${c.kind === "pie" ? "Pie" : c.kind === "line" ? "Line" : "Bar"} chart · ${c.values.length} data points` : "Chart"; })()
              : (previewForContent(a.content)?.replace(/[#*_`>|]/g, "").replace(/\s+/g, " ").trim() || ""),
        profileName: resolveProfile(a.linkedProfiles),
        owners: resolveOwners(a.linkedProfiles),
        source: a,
        pinned: !!a.pinned,
        tags: userVisibleTags(a.tags),
        isArtifact: true,
      })),
    ];
    return items.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  }, [documents, artifacts, profileMap]);

  // Apply profile filter. P2.4 remediation: use the unified passesProfileFilter
  // rule (shared/profile-filter.ts) instead of an inline `linked.some(...)` so
  // orphan items (no linkedProfiles) still show when the selection includes a
  // self profile — matching finance/journal/server semantics.
  const profileFiltered = useMemo(() => {
    if (filterMode === "everyone" || filterIds.length === 0) return allItems;
    return allItems.filter(item => passesProfileFilter(item.source?.linkedProfiles, scopeCtx));
  }, [allItems, filterMode, filterIds, scopeCtx]);

  // ── ONE filter pipeline, one set of counts ─────────────────────────────────
  //
  // Every number on this page — the summary tiles, the type chips, the tag
  // chips and the rendered cards — is derived HERE, from `profileFiltered`,
  // using these three predicates. A count that comes from a different set
  // than the list it labels is always eventually wrong (user report
  // 2026-08-17).
  //
  // The rule each chip follows: a chip's count excludes ONLY its own dimension,
  // so pressing it always yields exactly that many cards.
  // A scan IS a document — it is a row in the documents table whose file
  // happens to be an image (user report 2026-09-04). The chips overlap rather
  // than partition, which is fine — each chip's count equals the cards
  // pressing it yields.
  const matchesType = (i: UnifiedArtifact, tab: FilterTab) =>
    tab === "documents" ? (i.type === "document" || i.type === "scan")
    : tab === "ai_reports" ? i.type === "ai_report"
    : tab === "scans" ? i.type === "scan"
    : tab === "notes" ? (!!i.isArtifact && (i.source?.type === "note" || i.source?.type === "markdown") && kindKeyOf(i) !== "chart")
    : tab === "charts" ? kindKeyOf(i) === "chart"
    : tab === "checklists" ? kindKeyOf(i) === "checklist"
    : tab === "starred" ? !!i.pinned
    : true;  // "all"
  const matchesTag = (i: UnifiedArtifact, tag: string | null) =>
    !tag || (i.tags || []).some(x => x.toLowerCase() === tag.toLowerCase());
  const matchesSearch = (i: UnifiedArtifact, q: string) => {
    const s = q.trim().toLowerCase();
    if (!s) return true;
    return i.title.toLowerCase().includes(s)
      || i.typeLabel.toLowerCase().includes(s)
      || i.preview.toLowerCase().includes(s)
      || i.owners.some(n => n.toLowerCase().includes(s))
      || (i.tags || []).some(t => t.toLowerCase().includes(s));
  };

  /** THE rendered set. "Total" is this length, by definition. */
  const filtered = useMemo(
    () => profileFiltered.filter(i =>
      matchesType(i, activeTab) && matchesTag(i, activeTag) && matchesSearch(i, search)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [profileFiltered, activeTab, activeTag, search],
  );

  /** The same set, in the chosen order — ordering never hides a row. */
  const sorted = useMemo(() => {
    const out = [...filtered];
    const time = (d: string) => new Date(d).getTime() || 0;
    if (sort === "oldest") out.sort((a, b) => time(a.date) - time(b.date));
    else if (sort === "az") out.sort((a, b) => a.title.localeCompare(b.title));
    else if (sort === "starred") out.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || time(b.date) - time(a.date));
    else out.sort((a, b) => time(b.date) - time(a.date));
    return out;
  }, [filtered, sort]);

  /** Type-chip counts: scope + tag + search, broken down by type. Excludes the
   *  type filter itself so each chip predicts its own result. */
  const typeCounts = useMemo(() => {
    const base = profileFiltered.filter(i => matchesTag(i, activeTag) && matchesSearch(i, search));
    const counts = {
      all: base.length,
      documents: base.filter(i => i.type === "document" || i.type === "scan").length,
    } as Record<FilterTab, number>;
    for (const t of FILTER_TABS) if (counts[t.key] == null) counts[t.key] = base.filter(i => matchesType(i, t.key)).length;
    return counts;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profileFiltered, activeTag, search]);

  // Tag chips: scope + TYPE + search, counted per tag. Excludes the tag filter
  // itself so each chip predicts its own result.
  const allTags = useMemo(() => {
    const base = profileFiltered.filter(i => matchesType(i, activeTab) && matchesSearch(i, search));
    const counts = new Map<string, number>();
    for (const i of base) {
      for (const t of (i.tags || [])) {
        if (!t) continue;
        counts.set(t, (counts.get(t) || 0) + 1);
      }
    }
    // The active tag always stays visible even when the current type excludes
    // it — otherwise the chip you just pressed vanishes and you cannot unpress
    // it. It shows its true count here: 0.
    if (activeTag && !counts.has(activeTag)) counts.set(activeTag, 0);
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([tag, count]) => ({ tag, count }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profileFiltered, activeTab, activeTag, search]);

  const isLoading = docsLoading || artifactsLoading;
  // A list that failed with nothing cached is not an empty library (Rule 7),
  // and a list still loading has no count yet: "0 artifacts" over a skeleton
  // read as "your saved records are gone" until they appeared (2026-11-24).
  const loadFailed = (docsFailed && documentsData === undefined) || (artifactsFailed && artifactsData === undefined);
  const countsReady = !isLoading && !loadFailed;

  // Group documents by type when Documents tab is active
  const documentGroups = useMemo(() => {
    if (activeTab !== "documents") return null;
    const groups: Record<string, UnifiedArtifact[]> = {};
    const order = ["Generated", "Identity", "Medical", "Insurance", "Financial", "Legal", "Other"];
    for (const item of sorted) {
      const label = item.isArtifact ? "Generated" : getDocGroup((item.source as Document).type || "other").label;
      if (!groups[label]) groups[label] = [];
      groups[label].push(item);
    }
    return order.filter(l => groups[l]?.length > 0).map(l => ({
      label: l,
      icon: l === "Generated" ? Sparkles : (Object.values(DOC_TYPE_GROUPS).find(g => g.label === l)?.icon || Folder),
      items: groups[l],
    }));
  }, [sorted, activeTab]);

  // Summary band — every tile describes THE VISIBLE SET (Rule 1/4):
  // · Total            = `filtered.length` — exactly the cards rendered below.
  // · Files            = visible rows from the documents table (uploads + scans)
  // · Notes & reports  = visible rows authored in-app; Files + this === Total.
  // · Charts / Starred = narrower cuts of the same set.
  // F-59: no tile borrows the page's word "Artifacts" for a partial count.
  const stats = [
    { label: "Total", value: filtered.length, icon: Layers, color: "205 90% 60%", testId: "artifacts-stat-showing" },
    { label: "Files", value: filtered.filter(i => !i.isArtifact).length, icon: FileText, color: "268 75% 66%", testId: "artifacts-stat-files" },
    { label: "Notes & reports", value: filtered.filter(i => i.isArtifact).length, icon: StickyNote, color: "42 92% 56%", testId: "artifacts-stat-artifacts" },
    { label: "Charts", value: filtered.filter(i => kindKeyOf(i) === "chart").length, icon: BarChart3, color: "152 65% 48%", testId: "artifacts-stat-charts" },
    { label: "Starred", value: filtered.filter(i => i.pinned).length, icon: Star, color: "190 80% 55%", testId: "artifacts-stat-starred" },
  ];

  const liveSelected = selectedArtifact
    ? (allItems.find(it => it.id === selectedArtifact.id) || selectedArtifact)
    : null;

  return (
    <div className="h-full overflow-y-auto p-4 md:p-6 space-y-4 pb-24">
      {/* Header — title, what the page holds, and + Create. */}
      <div className="flex items-center gap-3">
        <span
          className="w-12 h-12 rounded-2xl flex items-center justify-center shrink-0 border"
          style={{ background: "linear-gradient(145deg, hsl(268 75% 66% / 0.28), hsl(268 75% 66% / 0.08))", borderColor: "hsl(268 75% 66% / 0.45)", boxShadow: "0 0 22px hsl(268 75% 66% / 0.3)" }}
        >
          <Archive className="h-6 w-6" style={{ color: "hsl(268 75% 72%)" }} />
        </span>
        <div className="flex-1 min-w-0">
          <h1 className="text-2xl font-bold leading-tight tracking-tight">Artifacts</h1>
          {/* QA 2026-09-18 F-59 / BUG-30: the header uses the PAGE's word,
              "artifacts", for the whole set, and says "N of M" only when a
              filter narrows what is showing. */}
          <p className="text-xs text-muted-foreground line-clamp-2" data-testid="artifacts-header-count">
            {!countsReady
              ? (isLoading ? "Loading your artifacts…" : "Couldn't load your artifacts")
              : <>{filtered.length !== profileFiltered.length ? `${filtered.length} of ` : ""}
                {profileFiltered.length} artifact{profileFiltered.length === 1 ? "" : "s"}</>} · Everything you create with Portol gets saved here.
          </p>
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="shrink-0 inline-flex items-center gap-1.5 h-10 px-4 rounded-xl text-sm font-semibold text-white shadow-lg"
              style={{ background: "linear-gradient(135deg, hsl(268 80% 62%), hsl(290 80% 58%))", boxShadow: "0 6px 20px -6px hsl(268 80% 60% / 0.7)" }}
              data-testid="button-artifacts-create"
            >
              <Plus className="h-4 w-4" /> Create
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            <DropdownMenuLabel className="text-xs text-muted-foreground">Create new…</DropdownMenuLabel>
            <DropdownMenuItem onSelect={() => hashNavigate("/editor/new/doc")}><FileText className="h-4 w-4 mr-2 text-blue-500" /> Document</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => hashNavigate("/editor/new/sheet")}><Table2 className="h-4 w-4 mr-2 text-green-600" /> Spreadsheet</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => hashNavigate("/workspace/notes")}><StickyNote className="h-4 w-4 mr-2 text-amber-500" /> Note</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onSelect={() => {
                try { sessionStorage.setItem("portol_chat_prefill", "Make me a chart of "); } catch { /* private mode */ }
                hashNavigate("/chat");
              }}
            >
              <Sparkles className="h-4 w-4 mr-2 text-purple-500" /> Ask AI to make one
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {/* Summary tiles */}
      <div className="grid grid-cols-5 gap-1.5 sm:gap-2" data-testid="artifacts-summary">
        {stats.map(s => {
          const Icon = s.icon;
          return (
            <div
              key={s.label}
              className="bubble !rounded-2xl px-1 py-2.5 text-center min-w-0"
              style={{ ["--accent-hsl" as any]: s.color, borderColor: `hsl(${s.color} / 0.45)`, boxShadow: `0 0 16px -6px hsl(${s.color} / 0.55), inset 0 0 18px -12px hsl(${s.color} / 0.6)` }}
              data-testid={s.testId}
            >
              <Icon className="h-4 w-4 mx-auto" style={{ color: `hsl(${s.color})` }} />
              <p className="mt-1 text-xl font-bold leading-none tabular-nums" aria-busy={isLoading || undefined}>{countsReady ? s.value : "—"}</p>
              <p className="mt-1 text-[11px] sm:text-xs text-muted-foreground leading-tight">{s.label}</p>
            </div>
          );
        })}
      </div>

      {/* Search · Smart Fill · profile filter */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative basis-full sm:basis-auto sm:flex-1 min-w-0">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <Input
            placeholder="Search artifacts..."
            value={search}
            onChange={e => setSearch(e.target.value)}
            className="pl-9 h-10 rounded-xl"
            data-testid="input-artifacts-search"
          />
          {search && (
            <button
              className="absolute right-3 top-1/2 -translate-y-1/2 p-0.5 rounded hover:bg-muted"
              onClick={() => setSearch("")}
              aria-label="Clear search"
            >
              <X className="h-3.5 w-3.5 text-muted-foreground" />
            </button>
          )}
        </div>
        <div className="flex-1 sm:flex-none flex items-center justify-end gap-2 min-w-0">
          <SmartFillTrigger />
          <MultiProfileFilter onChange={() => {}} compact />
        </div>
      </div>

      {/* Type chips — the count on each is exactly what pressing it shows. */}
      <div className="flex gap-1.5 overflow-x-auto pb-1 -mx-1 px-1 scrollbar-hide" data-swipe-ignore>
        {FILTER_TABS.map(tab => {
          const isActive = activeTab === tab.key;
          const Icon = tab.icon;
          const count = typeCounts[tab.key];
          return (
            <button
              key={tab.key}
              onClick={() => setActiveTab(tab.key)}
              aria-pressed={isActive}
              className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full text-xs font-medium whitespace-nowrap transition-colors border ${
                isActive
                  ? "bg-primary text-primary-foreground border-primary shadow-[0_0_14px_-4px_hsl(var(--primary))]"
                  : "bg-card/50 text-muted-foreground border-border/70 hover:bg-muted"
              }`}
              data-testid={`filter-${tab.key}`}
            >
              <Icon className="h-3.5 w-3.5" />
              {tab.label}
              <span className={`text-xs ${isActive ? "text-primary-foreground/80" : "text-muted-foreground/70"}`}>
                {countsReady ? `(${count})` : ""}
              </span>
            </button>
          );
        })}
      </div>

      {/* Wave 8: Tag filter chip strip (virtual folders). BUG-30: wraps. */}
      {allTags.length > 0 && (
        <div className="flex flex-wrap gap-1.5 pb-1 -mx-1 px-1 items-center" data-testid="artifacts-tag-strip">
          <Tag className="h-3 w-3 text-muted-foreground shrink-0" />
          <button
            onClick={() => setActiveTag(null)}
            className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-medium whitespace-nowrap transition-colors ${
              activeTag === null
                ? "bg-primary/10 text-primary border border-primary/30"
                : "bg-muted/40 text-muted-foreground hover:bg-muted/70 border border-transparent"
            }`}
            data-testid="tag-filter-all"
          >
            All tags
          </button>
          {allTags.slice(0, 24).map(({ tag, count }) => {
            const isActive = activeTag?.toLowerCase() === tag.toLowerCase();
            return (
              <button
                key={tag}
                onClick={() => setActiveTag(isActive ? null : tag)}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-medium whitespace-nowrap transition-colors ${
                  isActive
                    ? "bg-primary/10 text-primary border border-primary/30"
                    : "bg-muted/40 text-muted-foreground hover:bg-muted/70 border border-transparent"
                }`}
                data-testid={`tag-filter-${tag}`}
              >
                #{tag}
                <span className="text-muted-foreground/70">{count}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* View + sort */}
      <div className="flex items-center gap-2">
        <div className="inline-flex rounded-xl border border-border/70 bg-muted/30 p-0.5" role="group" aria-label="View">
          {([
            { key: "grid", label: "Grid", icon: LayoutGrid },
            { key: "list", label: "List", icon: ListIcon },
            { key: "gallery", label: "Gallery", icon: ImageIcon },
          ] as const).map(v => {
            const Icon = v.icon;
            const on = view === v.key;
            return (
              <button
                key={v.key}
                type="button"
                onClick={() => { setView(v.key); writePref("portol_artifacts_view", v.key); }}
                aria-pressed={on}
                className={`inline-flex items-center gap-1.5 h-8 px-3 rounded-lg text-xs font-medium transition-colors ${on ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"}`}
                data-testid={`view-${v.key}`}
              >
                <Icon className="h-3.5 w-3.5" /> {v.label}
              </button>
            );
          })}
        </div>
        <p className="hidden md:flex flex-1 min-w-0 items-center gap-2 text-xs text-muted-foreground" data-testid="artifacts-gallery-hint">
          <ImageIcon className="h-4 w-4 shrink-0" />
          <span className="leading-snug">Gallery shows larger previews (PDFs, images, etc.)</span>
        </p>
        <div className="flex-1 md:hidden" />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" className="inline-flex items-center gap-1.5 h-9 px-3 rounded-xl border border-border/70 bg-muted/30 text-xs font-medium" data-testid="button-artifacts-sort">
              {SORT_LABELS[sort]} <ChevronDown className="h-3.5 w-3.5" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-44">
            <DropdownMenuRadioGroup value={sort} onValueChange={(v) => { setSort(v as SortMode); writePref("portol_artifacts_sort", v); }}>
              {(Object.keys(SORT_LABELS) as SortMode[]).map(k => (
                <DropdownMenuRadioItem key={k} value={k}>{SORT_LABELS[k]}</DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {view !== "gallery" && (
        <p className="md:hidden -mt-2 flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <ImageIcon className="h-3.5 w-3.5 shrink-0" /> Gallery shows larger previews (PDFs, images, etc.)
        </p>
      )}

      {/* Content — a single malformed item can no longer blank the whole page
          (SectionErrorBoundary shows an inline retry). */}
      <SectionErrorBoundary name="artifacts-list" inline>
      {isLoading ? (
        <div className="grid gap-3 grid-cols-2 lg:grid-cols-3" data-testid="artifacts-loading">
          {[1, 2, 3, 4].map(i => (
            <div key={i} className="h-52 rounded-2xl bg-muted animate-pulse" />
          ))}
        </div>
      ) : loadFailed ? (
        <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-center space-y-2" role="alert" data-testid="artifacts-load-error">
          <p className="text-sm font-medium">Couldn't load your artifacts</p>
          <p className="text-xs text-muted-foreground">Nothing was deleted. Check your connection and try again.</p>
          <Button size="sm" variant="outline" onClick={() => { void refetchDocs(); void refetchArtifacts(); }} data-testid="artifacts-load-retry">Try again</Button>
        </div>
      ) : filtered.length === 0 ? (
        // "No artifacts yet" is reserved for a genuinely empty scope. When the
        // library HAS records and the current filters simply exclude them all,
        // say that instead and offer the way out (user report 2026-08-17).
        profileFiltered.length === 0 ? (
          <EmptyState scope="global"
            icon={Archive}
            label="No artifacts yet"
            hint="Upload documents, write notes, or ask the AI in chat for a chart, report or checklist."
            testId="artifacts-empty-none"
          />
        ) : (
          <EmptyState scope="global"
            icon={Search}
            label="No items match these filters"
            hint={[
              activeTab !== "all" ? FILTER_TABS.find(t => t.key === activeTab)?.label : null,
              activeTag ? `#${activeTag}` : null,
              search.trim() ? `"${search.trim()}"` : null,
            ].filter(Boolean).join(" · ") + ` — ${profileFiltered.length} item${profileFiltered.length === 1 ? "" : "s"} in this profile.`}
            ctaLabel="Clear filters"
            onCta={() => { setActiveTab("all"); setActiveTag(null); setSearch(""); }}
            testId="artifacts-empty-filtered"
          />
        )
      ) : view !== "list" && activeTab === "documents" && documentGroups ? (
        <div className="space-y-5">
          {documentGroups.map(g => {
            const Icon = g.icon;
            return (
              <div key={g.label} className="space-y-2">
                <div className="flex items-center gap-2 px-1">
                  <Icon className="h-3.5 w-3.5 text-muted-foreground" />
                  <span className="micro-label text-muted-foreground">{g.label}</span>
                  <span className="text-xs text-muted-foreground">({g.items.length})</span>
                </div>
                <CardsView items={g.items} view={view} actions={actions} selfName={selfName} />
              </div>
            );
          })}
        </div>
      ) : (
        <CardsView items={sorted} view={view} actions={actions} selfName={selfName} />
      )}
      </SectionErrorBoundary>

      {/* The full-screen viewer — the live row, its own controls, Share, X. */}
      <ArtifactViewer
        artifact={liveSelected?.source ?? null}
        owners={liveSelected?.owners}
        from="artifacts"
        onClose={() => setSelectedArtifact(null)}
      />

      {/* Controlled delete confirmation — the second tap (Rule 8). */}
      <AlertDialog open={!!pendingDelete} onOpenChange={(o) => { if (!o && !deleteMut.isPending) setPendingDelete(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete “{pendingDelete?.title}”?</AlertDialogTitle>
            <AlertDialogDescription>
              This permanently removes the file and any history. This cannot be undone.
            </AlertDialogDescription>
            {/* A failed delete says so: the card is put back and nothing was
                removed (integrity run ui-gaps-a.document-purge, 2026-11-28 —
                the dialog used to just re-enable its button in silence). */}
            {deleteMut.isError && deleteMut.variables?.id === pendingDelete?.id && (
              <p role="alert" className="text-sm text-destructive" data-testid="artifact-delete-error">
                Couldn't delete it — nothing was removed. Check your connection and try again.
              </p>
            )}
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleteMut.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={deleteMut.isPending}
              onClick={(e) => { e.preventDefault(); if (pendingDelete) deleteMut.mutate(pendingDelete); }}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              data-testid="button-artifact-delete-confirm"
            >
              {deleteMut.isPending ? "Deleting…" : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
