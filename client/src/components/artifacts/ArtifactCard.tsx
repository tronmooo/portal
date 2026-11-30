// The Artifacts card (owner's design): a drawn preview, the title, kind and
// owner chips, two lines of what it holds, when it changed, and star · share ·
// ⋯. Shared by the Artifacts tab's Grid / Gallery and the dashboard's
// Documents tab (owner, 2026-11-30: "I like the grid style, it should be in
// the documents tab").
import { formatTimeAgo } from "@/lib/format";
import { hashNavigate } from "@/lib/hashNavigate";
import { formatFieldKey, stringifyFieldFor } from "@/lib/field-display";
import { userVisibleTags } from "@shared/system-tags";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Shield, Heart, CreditCard, Scale, Folder, Star, Trash2, Pencil, MoreHorizontal,
  MessageSquare, Share2, ExternalLink,
} from "lucide-react";
import type { Document } from "@shared/schema";
import { documentHasFile } from "@shared/document-file";
import { ArtifactShareMenu } from "@/components/artifacts/ArtifactShareMenu";
import { ArtifactThumb } from "@/components/artifacts/ArtifactThumb";
import { DocumentThumb, documentHasPicture } from "@/components/artifacts/DocumentThumb";
import { KindBadge, artifactKind, displayTypeOf } from "@/components/artifacts/artifact-kinds";

// ─── Unified artifact type ──────────────────────────────────
export interface UnifiedArtifact {
  id: string;
  title: string;
  type: "document" | "note" | "ai_report" | "scan";
  typeLabel: string;
  /** Last change (an artifact's updatedAt, a document's upload). Sorts and labels. */
  date: string;
  preview: string;
  /** First owner's name — kept for search; the card renders `owners`. */
  profileName: string;
  /**
   * QA 2026-09-18 BUG-14: EVERY linked owner, in link order. A shared
   * document (Sarah Miller + Poop) used to show one chip — the first id —
   * so Artifacts said "Sarah Miller" while the Info tab and the calendar
   * said it was Poop's too.
   */
  owners: string[];
  source: any;
  // Wave 8: star (pin) + tag metadata. Only artifacts (not Documents) carry
  // these; for Document rows pinned is always false.
  pinned?: boolean;
  tags?: string[];
  /** True for Artifact rows (where we can call PATCH /api/artifacts/:id). */
  isArtifact?: boolean;
}

export function kindKeyOf(item: UnifiedArtifact): string {
  return item.isArtifact ? displayTypeOf(item.source) : item.type;
}

// ─── Document sub-type grouping ─────────────────────────────
export const DOC_TYPE_GROUPS: Record<string, { label: string; icon: React.ElementType }> = {
  drivers_license: { label: "Identity", icon: Shield },
  passport:        { label: "Identity", icon: Shield },
  identity:        { label: "Identity", icon: Shield },
  medical_report:  { label: "Medical",  icon: Heart },
  medical:         { label: "Medical",  icon: Heart },
  lab_report:      { label: "Medical",  icon: Heart },
  insurance:       { label: "Insurance", icon: Shield },
  receipt:         { label: "Financial", icon: CreditCard },
  financial:       { label: "Financial", icon: CreditCard },
  legal:           { label: "Legal",     icon: Scale },
  other:           { label: "Other",     icon: Folder },
};

export function getDocGroup(docType: string) {
  return DOC_TYPE_GROUPS[docType] || DOC_TYPE_GROUPS.other;
}

export function updatedLabel(dateStr: string) {
  if (!dateStr || isNaN(new Date(dateStr).getTime())) return "";
  return `Updated ${formatTimeAgo(dateStr)}`;
}


/**
 * One uploaded document as the card draws it. The Artifacts tab and the
 * dashboard's Documents tab build their cards through this, so the same
 * document reads the same on both (owner, 2026-11-30: the Documents grid
 * is the Artifacts grid).
 */
export function documentToUnified(d: Document, resolveOwners: (ids?: string[] | null) => string[]): UnifiedArtifact {
  const owners = resolveOwners(d.linkedProfiles as string[] | null | undefined);
  return {
    id: d.id,
    title: (d as any).title || d.name,
    type: (d.mimeType?.startsWith("image/") ? "scan" : "document") as UnifiedArtifact["type"],
    // QA 2026-09-18 BUG-31: a row whose photo was not kept (extract-only
    // upload) says so here, with the same predicate the viewer's
    // "no file attached" card uses, instead of advertising a "Scan".
    typeLabel: (d.mimeType?.startsWith("image/")
      ? "Scan"
      : (getDocGroup(d.type).label || "Document"))
      + (documentHasFile(d as any) ? "" : " · no file, extracted details only"),
    date: d.createdAt as unknown as string,
    // stringifyField, not `${v}` — extracted values include objects and
    // arrays (a receipt's line items), and template interpolation
    // rendered those as "[object Object],[object Object]".
    preview: d.extractedData
      ? Object.entries(d.extractedData as Record<string, unknown>)
          .slice(0, 3)
          .map(([k, v]) => `${formatFieldKey(k)}: ${stringifyFieldFor(k, v)}`)
          .filter(pair => !pair.endsWith(": "))
          .join(" · ")
          .slice(0, 100)
      : "",
    profileName: owners[0] || "",
    owners,
    source: d,
    pinned: false,
    // Never the dedupe hash, the extract-only marker or any other
    // internal tag (sha256:…, image-discarded, _…): they are not folders
    // and never reach the card, the chips or the filter (F-55 / BUG-30).
    tags: userVisibleTags((d as any).tags),
    isArtifact: false,
  };
}

export interface CardActions {
  onOpen: (item: UnifiedArtifact) => void;
  onTogglePin: (item: UnifiedArtifact) => void;
  onDelete: (item: UnifiedArtifact) => void;
}

export function shareTargetOf(item: UnifiedArtifact) {
  if (item.isArtifact) return { artifact: item.source };
  return {
    artifact: { title: item.title, type: "note", content: `${item.typeLabel}\n${item.preview}` },
    documentFile: documentHasFile(item.source as any)
      ? { id: item.id, name: item.source?.name || item.title, mimeType: item.source?.mimeType }
      : undefined,
  };
}

export function CardMenu({ item, actions }: { item: UnifiedArtifact; actions: CardActions }) {
  const t = item.isArtifact ? displayTypeOf(item.source) : item.type;
  const editable = item.isArtifact && (t === "note" || t === "doc" || t === "sheet");
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          onClick={(e) => e.stopPropagation()}
          className="h-8 w-8 rounded-full flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted/60 transition-colors"
          aria-label={`More for ${item.title}`}
          data-testid={`button-more-${item.id}`}
        >
          <MoreHorizontal className="h-4 w-4" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52" onClick={(e) => e.stopPropagation()}>
        <DropdownMenuItem onSelect={() => actions.onOpen(item)}>
          <ExternalLink className="h-4 w-4 mr-2" /> Open
        </DropdownMenuItem>
        {item.isArtifact && (
          <DropdownMenuItem
            onSelect={() => hashNavigate(`/chat?artifact=${encodeURIComponent(item.id)}`)}
            data-testid={`button-open-in-chat-${item.id}`}
          >
            <MessageSquare className="h-4 w-4 mr-2" /> Open in Chat
          </DropdownMenuItem>
        )}
        {editable && (
          <DropdownMenuItem
            onSelect={() => t === "note"
              ? hashNavigate(`/workspace/notes?note=${encodeURIComponent(item.id)}&from=artifacts`)
              : hashNavigate(`/editor/${item.id}`)}
          >
            <Pencil className="h-4 w-4 mr-2" /> Edit
          </DropdownMenuItem>
        )}
        {item.isArtifact && (
          <DropdownMenuItem onSelect={() => actions.onTogglePin(item)}>
            <Star className="h-4 w-4 mr-2" /> {item.pinned ? "Remove star" : "Star"}
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          className="text-destructive focus:text-destructive"
          onSelect={() => actions.onDelete(item)}
          data-testid={`button-delete-${item.id}`}
        >
          <Trash2 className="h-4 w-4 mr-2" /> Delete…
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function StarButton({ item, actions, size = "h-8 w-8" }: { item: UnifiedArtifact; actions: CardActions; size?: string }) {
  if (!item.isArtifact) return null;
  return (
    <button
      type="button"
      onClick={(e) => { e.stopPropagation(); actions.onTogglePin(item); }}
      className={`${size} rounded-full flex items-center justify-center hover:bg-muted/60 transition-colors`}
      title={item.pinned ? "Remove star" : "Star"}
      aria-label={item.pinned ? `Remove star from ${item.title}` : `Star ${item.title}`}
      aria-pressed={!!item.pinned}
      data-testid={`button-pin-${item.id}`}
    >
      <Star className={`h-4 w-4 ${item.pinned ? "fill-amber-400 text-amber-400" : "text-muted-foreground"}`} />
    </button>
  );
}

export function OwnerChips({ item }: { item: UnifiedArtifact }) {
  // BUG-14: every owner, not just the first. Two names fit on a card; beyond
  // that a "+N" chip carries the rest (full list in the title tooltip).
  if (item.owners.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1" title={item.owners.join(", ")} data-testid={`artifact-owners-${item.id}`}>
      {item.owners.slice(0, 2).map(name => (
        <span key={name} className="text-[11px] px-1.5 py-0.5 rounded-full border border-border/70 text-muted-foreground max-w-[8rem] truncate">{name}</span>
      ))}
      {item.owners.length > 2 && <span className="text-[11px] px-1.5 py-0.5 rounded-full border border-border/70 text-muted-foreground">+{item.owners.length - 2}</span>}
    </div>
  );
}

const shareTrigger = (
  <span className="h-8 w-8 rounded-full flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted/60 transition-colors">
    <Share2 className="h-4 w-4" />
  </span>
);

// ─── Artifact card (grid / gallery) ──────────────────────────
export function ArtifactCard({ item, actions, large }: { item: UnifiedArtifact; actions: CardActions; large?: boolean }) {
  const kindKey = kindKeyOf(item);
  const kind = artifactKind(kindKey);
  const Icon = kind.icon;
  const share = shareTargetOf(item);
  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={`Open ${item.title}`}
      className="bubble bubble-interactive group flex flex-col !rounded-2xl p-2.5 cursor-pointer pressable min-w-0"
      style={{ ["--accent-hsl" as any]: kind.hsl, borderColor: `hsl(${kind.hsl} / 0.32)`, boxShadow: `0 8px 24px -12px hsl(${kind.hsl} / 0.5)` }}
      onClick={() => actions.onOpen(item)}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); actions.onOpen(item); }
      }}
      data-testid={`artifact-card-${item.id}`}
    >
      <div className="relative">
        {item.isArtifact || !documentHasPicture(item.source)
          ? <ArtifactThumb type={kindKey} source={item.source} preview={item.preview} large={large} />
          : <DocumentThumb doc={item.source} className={large ? "h-40" : "h-24"} fallback={<ArtifactThumb type={kindKey} source={item.source} preview={item.preview} large={large} />} />}
        <span
          className="absolute left-2 top-2 h-8 w-8 rounded-lg flex items-center justify-center border backdrop-blur"
          style={{ background: `hsl(${kind.hsl} / 0.18)`, borderColor: `hsl(${kind.hsl} / 0.45)` }}
        >
          <Icon className="h-4 w-4" style={{ color: `hsl(${kind.hsl})` }} />
        </span>
      </div>
      <div className="flex-1 min-w-0 px-1 pt-2.5 space-y-1.5">
        <h4 className={`${large ? "text-base" : "text-sm"} font-semibold leading-snug line-clamp-2`}>{item.title}</h4>
        <div className="flex flex-wrap items-center gap-1.5">
          <KindBadge type={kindKey} label={item.isArtifact ? undefined : item.typeLabel.split(" · ")[0]} />
          <OwnerChips item={item} />
        </div>
        {item.preview && <p className="text-xs text-muted-foreground line-clamp-2">{item.preview}</p>}
        <p className="text-[11px] text-muted-foreground truncate">{updatedLabel(item.date)}</p>
      </div>
      <div className="flex items-center justify-end gap-0.5 pt-1 -mr-1">
        <StarButton item={item} actions={actions} />
        <ArtifactShareMenu artifact={share.artifact} documentFile={share.documentFile} trigger={shareTrigger} />
        <CardMenu item={item} actions={actions} />
      </div>
    </div>
  );
}
