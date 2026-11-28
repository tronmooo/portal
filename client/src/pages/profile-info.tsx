// ── Info tab: the home for everything about a person ─────────────────────────
// Hub Info tab. Two modes:
//   • /profiles/:id/info  → one profile's Info (identity fields, notes, tags,
//     documents, chat-saved facts, recent activity, latest journal).
//   • /profiles           → "Everyone combined" — a per-person Info summary for
//     all people plus the shared chat-saved facts.
//
// This is the canonical place where ALL data that doesn't fit a tracker shows
// up: profile `fields` (edited here or written by chat's update_profile),
// uploaded documents linked to the profile, and free-form "remembered" facts
// from chat (the memories store). The deep per-type data (assets, liabilities,
// finance) lives on the other hub tabs.
//
// Data comes from /api/profile-bootstrap/:id under the SAME cache key the
// detail page uses (["/api/profiles", id, "detail"]), so it's instant when
// you've already visited the profile and edits here reflect there too.
import { stillOnDeletedRecord } from "@/lib/leave-deleted";
import { NewNoteForm } from "@/components/notes/NewNoteForm";
import { DetailValueCells } from "@/components/details/DetailValueCells";
import { formatStoredDate } from "@/lib/dates";
import { isBirthDateField, formatYearMonth } from "@shared/date-precision";
import { useState, useRef, useEffect } from "react";
import { PERSON_LIKE_TYPES } from "@shared/scope";
import { Skeleton } from "@/components/ui/skeleton";
import { useRoute, useLocation, Link } from "wouter";
import { useQuery, useMutation } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { flattenProfile } from "@/lib/flattenProfile";
import { useProfileScope } from "@/hooks/useProfileScope";
import { useProfileDocuments } from "@/hooks/useProfileDocuments";
import { infoFieldsForType, readField, computeAge, birthdayForAge } from "@/lib/profile-fields";
import { useToast } from "@/hooks/use-toast";
import { useConfirmArm } from "@/hooks/useConfirmArm";
import { formatApiError } from "@/lib/formatError";
import { DocumentViewerDialog } from "@/components/DocumentViewer";
import { prefetchDocument } from "@/lib/document-preview";
import { Card } from "@/components/ui/card";
import { routeForEntity } from "@shared/entity-routes";
import { Button } from "@/components/ui/button";
import { CreateProfileDialog } from "@/components/CreateProfileDialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Plus, Check, X, Pencil, BookOpen, Activity as ActivityIcon, FileText, Brain, Layers, StickyNote, Tag, Trash2, Loader2 } from "lucide-react";
import { deleteProfileFields, fieldIdentity, isReservedFieldKey } from "@shared/profile-field-identity";
import { systemFieldEntries } from "@shared/system-fields";
import { devToolsEnabled } from "@/lib/dev-affordances";
import { checkProfileRename, MAX_PROFILE_NAME_LENGTH } from "@shared/profile-rename";
import { checkProfileDelete, profileDeleteWarning } from "@shared/profile-delete";
import { invalidateDomain, invalidateDomains } from "@/lib/cache-bus";
import EditableTitle from "@/components/EditableTitle";
import { stringifyField, previewUnrenderable } from "@/lib/field-display";
import { SectionHeading } from "@/components/ui/section-heading";
import { BubbleSkeletonGrid } from "@/components/ui/skeleton";

// Where an activity row's record actually lives — the page that can edit it.
// Unknown kinds return null and stay plain text rather than navigating
// somewhere that cannot show them.
export function timelineRoute(item: { type?: string; id?: string; data?: any } | null | undefined): string | null {
  if (!item) return null;
  switch (String(item.type || "")) {
    case "tracker": return item.data?.trackerId ? `/trackers?tracker=${item.data.trackerId}` : "/trackers";
    case "expense": return "/finance";
    case "task": return "/tasks";
    case "event": return "/calendar";
    case "journal": return "/journal";
    case "document": return routeForEntity("document", item.id);
    default: return null;
  }
}

function timeAgo(ts: string | undefined): string {
  if (!ts) return "";
  const d = new Date(ts).getTime();
  if (isNaN(d)) return "";
  const s = Math.max(0, Date.now() - d) / 1000;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

// The Executive tab's accents, so a heading here is the same colour it is
// there: blue = informational, purple = AI/derived, orange = documents.
const INFO_TONE = {
  fields: "213 90% 62%",
  group: "240 60% 65%",
  notes: "43 96% 53%",
  tags: "173 60% 44%",
  docs: "25 80% 54%",
  memories: "280 75% 62%",
  activity: "155 65% 45%",
  journal: "262 70% 62%",
};

// What kind of record an Info page can hold. This screen is only ever reached
// for a person-shaped profile — profile-route-dispatch.tsx sends self/person/
// pet here and every other type to the per-type detail page — so the type
// picker offers those two and nothing else. Offering "vehicle" or "loan" here
// let one click re-type a person into a record this page cannot show, which
// then vanished from the people list on the next render.
const INFO_PROFILE_TYPES = ["person", "pet"] as const;

function fieldLabel(key: string): string {
  return key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, c => c.toUpperCase());
}

// Nested storage groups on a profile's `fields`. We no longer hide these — they
// render as labeled sub-sections so nothing the user (or chat) saved is buried.
const NESTED_GROUP_KEYS = new Set([
  "vehicles", "insurance", "housing", "other", "finance", "subscriptions",
  "utilities", "personal", "identity", "health", "contact", "emergency",
  "pets", "pet",
]);

// ── Route dispatcher: one profile's Info, or the combined view ───────────────
// /profiles/:id/info → that person. /profiles → everyone in the current scope.
//
// NEITHER BRANCH MAY NAVIGATE. Which Info location matches the profile scope is
// decided in exactly one place — reconcileInfoRoute (hub-routes.ts), applied by
// HubShell — and this page renders whatever location it is handed.
//
// This is not a style rule, it is the fix for a hard crash. `/profiles` used to
// redirect to the Self profile's Info page, while reconcileInfoRoute redirected
// `/profiles/<self>/info` back to `/profiles` whenever the scope was not
// exactly one person. Switching to Everyone from any Info page put the two in a
// redirect loop: React error #185 ("Maximum update depth exceeded") and a
// white-screen "Something went wrong". Reproduced 2/2 in the 2026-08-05 QA pass.
export default function ProfileInfoPage() {
  const [singleMatch, singleParams] = useRoute("/profiles/:id/info");
  const id = singleMatch ? ((singleParams as { id?: string } | null)?.id || "") : "";
  if (id) return <SingleProfileInfo id={id} />;
  return <EveryoneInfo />;
}

// ── Everyone (or a multi-person selection) ───────────────────────────────────
// The per-person summary the Info tab owes an aggregated scope: one card per
// person in scope, each opening that person's full Info page, plus the shared
// chat-saved facts (which are user-level, not per-profile).
function EveryoneInfo() {
  const [, navigate] = useLocation();
  const scope = useProfileScope();

  // PERF Phase 2.3 (2026-07-16): the FULL /api/profiles is heavy (select * incl.
  // JSONB — measured 6.4s in production), so we read the lite endpoint under the
  // key the hub switcher and route dispatcher already share. When the bootstrap
  // has seeded the full list we resolve with ZERO network AND get `fields`, so
  // the cards can show a line of real detail instead of just a name.
  const fullProfilesCache = queryClient.getQueryData<any[]>(["/api/profiles"]);
  const { data: profiles, isLoading } = useQuery<any[]>({
    queryKey: ["/api/profiles", "lite"],
    queryFn: async () => (await apiRequest("GET", "/api/profiles/lite")).json(),
    initialData: fullProfilesCache as any[] | undefined,
    staleTime: 30_000,
  });

  useEffect(() => { document.title = "Everyone · Info — Portol"; }, []);
  // Adding a person by hand. Until 2026-11-28 no screen offered it: the
  // quick-create button that opened this dialog was removed on 2026-05-06,
  // and the dialog was only opened filtered to assets and liabilities, so a
  // person could be added only by asking the chat. Pressing this is the
  // explicit request Rule 13 asks for.
  const [addPersonOpen, setAddPersonOpen] = useState(false);

  const everyone = (profiles || []).filter((p: any) => PERSON_TYPES.has(p?.type));
  // A multi-person selection is still an aggregated scope — show exactly the
  // people the rest of the hub is aggregating, not all of them.
  const people = scope.mode === "selected" && scope.selectedIds.length > 0
    ? everyone.filter((p: any) => scope.selectedIds.includes(p.id))
    : everyone;

  if (isLoading && everyone.length === 0) {
    return (
      <div className="p-4 md:p-6 space-y-4" data-testid="page-profile-info">
        <Skeleton className="h-11 w-48 rounded-full" />
        <BubbleSkeletonGrid count={4} rows={1} height={96}
          className="grid-cols-1 sm:grid-cols-2 lg:grid-cols-3" />
      </div>
    );
  }

  return (
    <div className="p-4 md:p-6 space-y-5 overflow-y-auto h-full pb-24" data-testid="page-profile-info">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <h1 className="text-lg font-bold tracking-tight leading-tight truncate" data-testid="info-name">
            {scope.mode === "selected" && scope.selectedIds.length > 0 ? "Selected people" : "Everyone"}
          </h1>
          <p className="text-xs text-muted-foreground">
            {people.length} {people.length === 1 ? "person" : "people"} · tap anyone to open their info
          </p>
        </div>
        <Button size="sm" variant="outline" className="h-8 gap-1.5 shrink-0" onClick={() => setAddPersonOpen(true)} data-testid="button-add-person">
          <Plus className="h-3.5 w-3.5" /> Add person
        </Button>
      </div>
      <CreateProfileDialog
        open={addPersonOpen}
        onClose={() => setAddPersonOpen(false)}
        initialCategoryFilter="people"
        titleOverride="Add a person or pet"
        onCreated={(created) => { setAddPersonOpen(false); navigate(`/profiles/${created.id}/info`); }}
      />

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2" data-testid="info-people">
        {people.map((p: any) => (
          <PersonSummaryCard key={p.id} profile={p} onOpen={() => navigate(`/profiles/${p.id}/info`)} />
        ))}
        {people.length === 0 && (
          <p className="col-span-full text-xs text-muted-foreground py-4 text-center">No people yet.</p>
        )}
      </div>

      {/* Chat-saved facts are stored per USER, not per profile, so they belong
          to the combined view as much as to Self's. */}
      <MemoriesSection />
    </div>
  );
}

// Rule 28: one definition of "who is a person here" — shared/scope.ts.
const PERSON_TYPES = PERSON_LIKE_TYPES;

// One person's row in the combined view: who they are, and the first couple of
// identity details we already hold, so the list is a summary rather than an
// index of names. Falls back gracefully to just the name when the lite payload
// (which carries no `fields`) is all we have.
function PersonSummaryCard({ profile, onOpen }: { profile: any; onOpen: () => void }) {
  const fields = profile.fields || {};
  const chips: string[] = [];
  const age = computeAge(readField(fields, "birthday"));
  if (age) chips.push(age);
  for (const d of infoFieldsForType(profile.type)) {
    if (chips.length >= 3) break;
    const v = readField(fields, d.key);
    if (v === undefined || v === null || v === "") continue;
    const text = stringifyField(v);
    if (text) chips.push(text);
  }
  const tags: string[] = Array.isArray(profile.tags) ? profile.tags : [];

  return (
    <Card
      className="p-3 flex items-center gap-3 cursor-pointer hover:border-primary/50 transition-colors"
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen(); } }}
      data-testid={`info-person-${profile.id}`}
    >
      <span
        className="medallion relative w-10 h-10 shrink-0 overflow-hidden"
        style={{ ["--accent-hsl" as any]: INFO_TONE.fields }}
      >
        {profile.avatar
          ? <img src={profile.avatar} alt="" className="w-full h-full object-cover rounded-full" />
          : <span className="text-sm font-bold">{(profile.name || "?").charAt(0).toUpperCase()}</span>}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-semibold truncate">{profile.name}</span>
        <span className="block text-[11px] text-muted-foreground truncate capitalize">
          {chips.length > 0 ? chips.join(" · ") : profile.type}
        </span>
        {tags.length > 0 && (
          <span className="mt-1 flex flex-wrap gap-1">
            {tags.slice(0, 3).map((t: string) => (
              <Badge key={t} variant="secondary" className="text-[11px] px-1.5 py-0">{t}</Badge>
            ))}
          </span>
        )}
      </span>
    </Card>
  );
}

// ── One profile's Info ────────────────────────────────────────────────────────
function SingleProfileInfo({ id }: { id: string }) {
  const [, navigate] = useLocation();
  const { toast } = useToast();
  const avatarInputRef = useRef<HTMLInputElement>(null);
  const [addingField, setAddingField] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [newKey, setNewKey] = useState("");
  const [newVal, setNewVal] = useState("");

  const { data: profile, isLoading, error } = useQuery<any>({
    queryKey: ["/api/profiles", id, "detail"],
    queryFn: async () => {
      const res = await apiRequest("GET", `/api/profile-bootstrap/${id}`);
      const b = await res.json();
      if (b?.detail) {
        if (b.profiles) queryClient.setQueryData(["/api/profiles"], b.profiles);
        return flattenProfile(b.detail);
      }
      const r2 = await apiRequest("GET", `/api/profiles/${id}/detail`);
      return flattenProfile(await r2.json());
    },
    enabled: !!id,
    staleTime: 30_000,
  });

  // The SAME query and the SAME rule as the Documents tab (shared/document-
  // scope), so the count this page shows is the length of the list that tab
  // renders. Reading the server embed alone counted a document the tab did
  // not list (2026-09-17: "Documents 3" here, 2 there).
  const documents: any[] = useProfileDocuments<any>(id, profile?.relatedDocuments);

  useEffect(() => {
    if (profile?.name) document.title = `${profile.name} · Info — Portol`;
  }, [profile?.name]);

  // Single PATCH mutation for every field/notes/tags edit — merges into the
  // existing fields object so we never clobber sibling keys (same shape the
  // detail page uses).
  const patch = useMutation({
    mutationFn: async (body: any) => { await apiRequest("PATCH", `/api/profiles/${id}`, body); },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/profiles", id, "detail"] });
      // A profile OWNS dates (birthday, anniversary, licence expiry): the
      // profiles domain busts the calendar, date-rules and notifications too.
      void invalidateDomains("profiles");
    },
    onError: (err: Error) => toast({ title: "Failed to save", description: formatApiError(err), variant: "destructive" }),
  });

  const saveField = (key: string, value: string) =>
    patch.mutate({ fields: { [key]: value } });
  // Age has no field of its own: typing a new age moves the birth year
  // (birthdayForAge), so Age and Birthday can never disagree.
  const saveAge = (value: string) => {
    const birthday = readField(profile?.fields || {}, "birthday");
    if (computeAge(birthday) === value.trim()) return;
    const next = birthdayForAge(birthday, value);
    if (!next) {
      toast({ title: "Couldn't change the age", description: "Type a whole number of years, like 27 — or change the birthday instead.", variant: "destructive" });
      return;
    }
    saveField("birthday", next);
  };
  // Profile field delete must use the explicit `fieldsToDelete` signal.
  // The storage layer (mergeAndApplyDeletes) MERGES incoming `fields` on top
  // of the existing JSONB, so sending `{ fields: rest }` with the key omitted
  // is a no-op — the removed key stays in storage and re-surfaces on refresh.
  // Optimistically strip the key from the detail cache so the X click feels
  // instant, and roll back if the PATCH fails. Mirrors the pattern used in
  // profile-detail.tsx so both Info and Detail pages behave the same way.
  const removeField = (key: string) => {
    (async () => {
      await queryClient.cancelQueries({ queryKey: ["/api/profiles", id, "detail"] });
      const prev = queryClient.getQueryData(["/api/profiles", id, "detail"]);
      queryClient.setQueryData(["/api/profiles", id, "detail"], (old: any) => {
        if (!old?.fields) return old;
        // Use the SAME resolver the server uses, so the optimistic view and the
        // saved result agree. Destructuring `{ [key]: _drop, ...rest }` only
        // removed an exact top-level key — a nested `identity.licenseNumber`
        // stayed put and the card sat there until the refetch landed.
        return { ...old, fields: deleteProfileFields(old.fields, [key]).fields };
      });
      try {
        await apiRequest("PATCH", `/api/profiles/${id}`, { fieldsToDelete: [key] });
        queryClient.invalidateQueries({ queryKey: ["/api/profiles", id, "detail"] });
        void invalidateDomains("profiles");
      } catch (err: any) {
        if (prev !== undefined) queryClient.setQueryData(["/api/profiles", id, "detail"], prev);
        toast({ title: "Failed to remove", description: formatApiError(err), variant: "destructive" });
      }
    })();
  };

  // ── Rename ────────────────────────────────────────────────────────────────
  // The name is the profile's identity on every screen that mentions it, and
  // until now this header rendered it as static text — the only way to change
  // it was to ask chat, which silently dropped the change (see
  // shared/profile-rename.ts). Renaming by hand is the same write chat makes.
  const renameProfile = async (next: string) => {
    if (!id || !profile) return;
    // Same rules the AI path is held to, so a collision is refused identically
    // whichever door the rename came in by.
    const known: Array<{ id: string; name: string }> =
      (queryClient.getQueryData(["/api/profiles"]) as any[] | undefined)?.filter(
        (p: any) => p && typeof p.id === "string" && typeof p.name === "string",
      ) ?? [];
    const check = checkProfileRename(known, id, next, profile.name);
    if (check.status === "unchanged") return;
    if (check.status === "rejected") {
      toast({ title: "Couldn't rename", description: check.error, variant: "destructive" });
      throw new Error(check.error);
    }
    try {
      await apiRequest("PATCH", `/api/profiles/${id}`, { name: check.name });
    } catch (err: any) {
      toast({ title: "Failed to rename", description: formatApiError(err), variant: "destructive" });
      throw err;
    }
    // A name is rendered by owner badges, list rows, search and the profile
    // switcher as well as this header — none of which live under the profile
    // queries. A rename is rare; refresh the lot so nothing keeps showing the
    // old name.
    await invalidateDomain("everything");
    toast({ title: `Renamed to ${check.name}` });
  };

  // Re-typing the record. A type decides which tab it lives on, which fields
  // it suggests and whether it counts toward net worth, so the change touches
  // more than this page — refresh broadly, as a rename does.
  const changeType = async (nextType: string) => {
    if (!id || !profile || nextType === profile.type) return;
    try {
      await apiRequest("PATCH", `/api/profiles/${id}`, { type: nextType });
    } catch (err: any) {
      toast({ title: "Couldn't change type", description: formatApiError(err), variant: "destructive" });
      return;
    }
    await invalidateDomain("everything");
    toast({ title: `Now a ${nextType}` });
  };

  // ── Delete this profile ───────────────────────────────────────────────────
  // The Info tab is where a person or pet is created, renamed, re-typed and
  // edited — and until now the ONLY thing it could not do was end the record.
  // A profile added by mistake (or a pet that is no longer part of the
  // household) had no manual removal at all; the delete existed on the
  // liability/asset detail pages and nowhere a person could reach it.
  //
  // DELETE /api/profiles/:id cascades server-side: everything this profile
  // solely owns goes with it, and anything co-owned keeps the row and drops
  // this owner. That is the whole point of the confirmation copy — the user is
  // told what goes and what stays before the button is live.
  const deleteProfile = useMutation({
    mutationFn: async () => {
      await apiRequest("DELETE", `/api/profiles/${id}`);
    },
    onSuccess: async () => {
      // Drop the row from the cached list first so the switcher, owner badges
      // and people list don't render a profile the server no longer has while
      // the refetch is in flight.
      queryClient.setQueryData(["/api/profiles"], (old: any) =>
        Array.isArray(old) ? old.filter((p: any) => p?.id !== id) : old);
      queryClient.setQueryData(["/api/profiles", "lite"], (old: any) =>
        Array.isArray(old) ? old.filter((p: any) => p?.id !== id) : old);
      queryClient.removeQueries({ queryKey: ["/api/profiles", id, "detail"] });
      setConfirmingDelete(false);
      // The cascade reaches trackers, tasks, events, expenses, documents and
      // journal entries — every domain — so refresh the lot rather than
      // guessing which screens held one of this profile's rows.
      await invalidateDomain("everything");
      toast({ title: `Deleted ${profile?.name || "profile"}`, description: "The profile and everything it owned have been removed." });
      if (stillOnDeletedRecord(id)) navigate("/profiles");
    },
    onError: (err: Error) => {
      setConfirmingDelete(false);
      toast({ title: "Couldn't delete", description: formatApiError(err), variant: "destructive" });
    },
  });

  const avatarMutation = useMutation({
    mutationFn: async (payload: { fileData: string; mimeType: string }) => {
      await apiRequest("POST", `/api/profiles/${id}/photo`, payload);
    },
    onSuccess: () => {
      toast({ title: "Photo updated" });
      queryClient.invalidateQueries({ queryKey: ["/api/profiles", id, "detail"] });
      void invalidateDomains("profiles");
    },
    onError: (err: Error) => toast({ title: "Failed to update photo", description: formatApiError(err), variant: "destructive" }),
  });
  const onAvatarChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) { toast({ title: "Image too large", description: "Choose an image under 5MB", variant: "destructive" }); return; }
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = reader.result as string;
      avatarMutation.mutate({ fileData: result.includes(",") ? result.split(",")[1] : result, mimeType: file.type || "image/jpeg" });
    };
    reader.readAsDataURL(file);
  };

  if (isLoading) {
    return (
      <div className="p-4 md:p-6 space-y-4" data-testid="page-profile-info">
        <Skeleton className="h-11 w-48 rounded-full" />
        <BubbleSkeletonGrid count={6} rows={1} height={72}
          className="grid-cols-2 sm:grid-cols-3 lg:grid-cols-6" />
      </div>
    );
  }
  if (error || !profile) {
    return (
      <div className="p-6 text-center" data-testid="page-profile-info">
        <p className="text-sm text-destructive mb-2">Profile not found</p>
        <Link href="/profiles" className="text-xs text-primary underline">Back to Info</Link>
      </div>
    );
  }

  const fields = profile.fields || {};
  const defs = infoFieldsForType(profile.type);
  const shownKeys = new Set(defs.map(d => d.key.toLowerCase()));
  // Identity fields that have a value, in declared order.
  const rows: Array<{ key: string; label: string; value: string }> = [];
  const age = computeAge(readField(fields, "birthday"));
  if (age) rows.push({ key: "__age", label: "Age", value: age });
  for (const d of defs) {
    const v = readField(fields, d.key);
    if (v === undefined || v === null || v === "") continue;
    // String(v) on a composite field renders the literal "[object Object]" —
    // which is what ADDRESS showed on this screen.
    //
    // Do NOT skip a field stringifyField can't render. This row carries the
    // delete button, so skipping it leaves a field the user can neither read
    // nor remove — the same "why won't it let me delete them" dead end that
    // the always-visible X was added to fix. Show a preview instead.
    // A birthday reads as a date, at the precision it was given: "born in
    // March 2020" is "March 2020", never an invented March 1.
    const asDate = isBirthDateField(d.key) && typeof v === "string"
      ? (formatYearMonth(v) || formatStoredDate(v))
      : "";
    const text = asDate || stringifyField(v) || previewUnrenderable(v);
    rows.push({ key: d.key, label: d.label, value: text });
  }
  // Custom scalar fields the user (or chat) added that aren't in the identity
  // whitelist and aren't nested storage groups — surfaced so "+ Add field" AND
  // anything saved from chat via update_profile shows up.
  // What the cards above already show, keyed by canonical field identity, so a
  // nested group can tell a repeat from a genuinely different value.
  const shownByIdentity = new Map<string, string>();
  for (const r of rows) {
    if (r.key.startsWith("__")) continue;
    shownByIdentity.set(fieldIdentity(r.key), r.value);
  }
  const nestedGroups: Array<{ key: string; entries: Array<[string, any]> }> = [];
  // Rule 25: system fields never render as editable fields. Developer Mode
  // (dev-affordances) may REVEAL them — read-only, under a "system" badge —
  // through the one gate in shared/system-fields; ordinary builds see nothing.
  const systemRows: Array<[string, unknown]> = devToolsEnabled() ? systemFieldEntries(fields) : [];
  for (const [k, v] of Object.entries(fields)) {
    // Internal bookkeeping, never a field the user typed or wants to see:
    // `_extractionActions` (the marker a document write leaves so a re-run
    // recognises its own work) rendered as a section titled "_extraction
    // Actions" holding a dedupe key and a timestamp; `_docFields` escaped only
    // because its values happen to be objects (D294). The same predicate the
    // delete sweep uses to refuse these keys decides they aren't shown, so the
    // screen can never again offer an X that cannot remove anything.
    if (isReservedFieldKey(k)) continue;
    if (shownKeys.has(k.toLowerCase())) continue;
    if (["dateofbirth", "dob"].includes(k.toLowerCase())) continue;
    if (v === undefined || v === null || v === "") continue;
    if (typeof v === "object") {
      // Render nested groups (and known group keys) as their own sub-section.
      const entries = Array.isArray(v)
        ? v.map((item, i) => [String(i + 1), typeof item === "object" ? JSON.stringify(item) : item] as [string, any])
        : Object.entries(v).filter(([kk, vv]) => {
            if (vv === undefined || vv === null || vv === "" || typeof vv === "object") return false;
            // A nested copy of a fact already on the card above is the same
            // fact, not a second one: `identity.dateOfBirth` beside the
            // BIRTHDAY chip read as two birthdays (D294). Values must agree —
            // a genuinely different nested value still shows.
            const shownValue = shownByIdentity.get(fieldIdentity(kk));
            return !(shownValue !== undefined && String(shownValue).trim() === String(vv).trim());
          });
      if (entries.length > 0) nestedGroups.push({ key: k, entries });
      continue;
    }
    if (NESTED_GROUP_KEYS.has(k)) continue; // group key holding a scalar — skip label noise
    rows.push({ key: k, label: fieldLabel(k), value: stringifyField(v) });
  }

  const timeline: any[] = Array.isArray(profile.timeline) ? profile.timeline.slice(0, 6) : [];
  const journal: any[] = Array.isArray(profile.relatedJournal) ? profile.relatedJournal : [];
  // The entry written to most recently, whatever order the list arrived in.
  const latestJournal = [...journal].sort((a, b) =>
    String(b.updatedAt || b.createdAt || "").localeCompare(String(a.updatedAt || a.createdAt || "")))[0];
  const initial = (profile.name || "?").charAt(0).toUpperCase();
  const isSelf = profile.type === "self";
  // One rule, read by the screen and by DELETE /api/profiles/:id.
  const deletable = checkProfileDelete(profile);

  return (
    <div className="p-4 md:p-6 space-y-5 overflow-y-auto h-full pb-24" data-testid="page-profile-info">
      {/* Header — info-focused, compact identity chip (avatar de-emphasized). */}
      <div className="flex items-center gap-3">
        <button
          onClick={() => avatarInputRef.current?.click()}
          className="medallion pressable relative w-11 h-11 overflow-hidden"
          style={{ ["--accent-hsl" as any]: INFO_TONE.fields }}
          aria-label="Change photo"
          data-testid="info-avatar"
          title="Change photo"
        >
          {profile.avatar
            ? <img src={profile.avatar} alt="" className="w-full h-full object-cover rounded-full" />
            : <span className="text-base font-bold">{initial}</span>}
        </button>
        <input ref={avatarInputRef} type="file" accept="image/*" className="hidden" onChange={onAvatarChange} />
        <div className="min-w-0 flex-1">
          <EditableTitle
            value={profile.name || ""}
            onSave={renameProfile}
            className="text-lg font-bold tracking-tight leading-tight truncate"
            inputClassName="text-lg font-bold"
            maxLength={MAX_PROFILE_NAME_LENGTH}
            placeholder="Name"
            editLabel="Rename"
            testId="info-name"
          />
          {/* The KIND of record this is. Chat could re-type a profile from the
              day update_profile existed; this screen could not, so "my truck
              shows up as a person" had no manual fix. The self profile keeps
              its type — the app resolves the user's own record by it. */}
          {isSelf ? (
            <p className="text-xs text-muted-foreground capitalize" data-testid="info-type">{profile.type}</p>
          ) : (
            <Select value={profile.type} onValueChange={(t) => changeType(t)}>
              <SelectTrigger
                className="h-6 px-1.5 -ml-1.5 w-auto gap-1 border-0 bg-transparent text-xs text-muted-foreground capitalize hover:bg-muted/60 focus:ring-0"
                aria-label="Change type"
                data-testid="info-type"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {/* A row carrying a type outside the list (an older record, a
                    hand-written import) keeps its own option, so opening the
                    menu never blanks the value it is showing. */}
                {((INFO_PROFILE_TYPES as readonly string[]).includes(profile.type)
                  ? INFO_PROFILE_TYPES
                  : [profile.type, ...INFO_PROFILE_TYPES]
                ).map((t: string) => (
                  <SelectItem key={t} value={t} className="capitalize text-xs" data-testid={`info-type-${t}`}>{t}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </div>
        <Button variant="outline" size="sm" className="h-8 gap-1 text-xs" onClick={() => setAddingField(v => !v)} data-testid="info-add-field">
          <Plus className="h-3.5 w-3.5" /> Add field
        </Button>
      </div>

      {/* Add-field inline form */}
      {addingField && (
        <Card className="p-3 flex flex-wrap items-end gap-2" data-testid="info-add-field-form">
          <div className="flex-1 min-w-[120px]">
            <label className="micro-label text-muted-foreground">Field</label>
            <Input value={newKey} onChange={e => setNewKey(e.target.value)} placeholder="e.g. Nickname" className="h-8 text-xs" data-testid="info-new-key" />
          </div>
          <div className="flex-1 min-w-[120px]">
            <label className="micro-label text-muted-foreground">Value</label>
            <Input value={newVal} onChange={e => setNewVal(e.target.value)} placeholder="Value" className="h-8 text-xs" data-testid="info-new-val" />
          </div>
          <Button
            size="sm" className="h-8 text-xs"
            disabled={!newKey.trim() || !newVal.trim()}
            onClick={() => { saveField(newKey.trim(), newVal.trim()); setNewKey(""); setNewVal(""); setAddingField(false); }}
            data-testid="info-new-save"
          >Add</Button>
        </Card>
      )}

      {/* Identity field grid */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2" data-testid="info-fields">
        {rows.map(r => (
          <FieldCell
            key={r.key}
            label={r.label}
            value={r.value}
            editable
            onSave={r.key === "__age" ? (v) => saveAge(v) : (v) => saveField(r.key, v)}
            // Age is read from the birthday, so removing Age removes the birthday.
            onRemove={() => removeField(r.key === "__age" ? "birthday" : r.key)}
          />
        ))}
        {rows.length === 0 && (
          <p className="col-span-full text-xs text-muted-foreground py-4 text-center">No details yet — tap “Add field”.</p>
        )}
      </div>
      {/* Values saved as characteristics (chat, the earlier Details box) —
          same cards: tap to change, X to remove. */}
      <DetailValueCells entityType="profile" entityId={profile.id} />

      {/* Developer Mode only: internal metadata, read-only (Rule 25). */}
      {systemRows.length > 0 && (
        <Card className="p-4 border-dashed" data-testid="info-system-fields">
          <SectionHeading title="System" icon={Layers} accent={INFO_TONE.group} count={systemRows.length} />
          <p className="text-[11px] text-muted-foreground mt-1">Internal bookkeeping — visible in Developer Mode only, never editable.</p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mt-2">
            {systemRows.map(([k, v]) => (
              <div key={k} className="rounded-md border border-border/60 bg-muted/30 px-2.5 py-1.5 min-w-0" data-testid={`info-system-field-${k}`}>
                <div className="flex items-center gap-1.5">
                  <span className="text-[11px] font-mono text-muted-foreground truncate">{k}</span>
                  <Badge variant="outline" className="micro-label px-1 py-0 h-4">system</Badge>
                </div>
                <pre className="text-[11px] font-mono text-foreground/80 whitespace-pre-wrap break-all mt-1 max-h-24 overflow-auto">
                  {typeof v === "object" && v !== null ? JSON.stringify(v, null, 1) : String(v)}
                </pre>
              </div>
            ))}
          </div>
        </Card>
      )}

      {/* Nested field groups (e.g. finance, health, credentials) */}
      {nestedGroups.map(g => (
        <Card className="p-4" key={g.key} data-testid={`info-group-${g.key}`}>
          <SectionHeading title={fieldLabel(g.key)} icon={Layers} accent={INFO_TONE.group} count={g.entries.length} />
          {/*
            Nested-group fields used to render as plain <div> text — no
            FieldCell, no onSave, no onRemove. Every value under IDENTITY,
            PERSONAL, VEHICLES etc. was permanently read-only, which is most of
            what a scanned document writes.

            User, 2026-07-26: "Why won't it let me edit these or delete them".
            They were right: on this screen those fields had no CRUD at all.

            They now use the SAME FieldCell as the top-level grid, so a nested
            field edits and deletes exactly like any other. `removeField` sweeps
            nested groups by field identity (shared/profile-field-identity), so
            deleting `identity.licenseNumber` really removes it rather than
            leaving a twin to be promoted back on the next read.
          */}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2 mt-2">
            {g.entries.map(([k, v]) => (
              <FieldCell
                key={k}
                label={fieldLabel(k)}
                value={stringifyField(v)}
                editable
                onSave={(nv) => saveField(k, nv)}
                onRemove={() => removeField(k)}
              />
            ))}
          </div>
        </Card>
      ))}


      {/* Notes + Tags */}
      <NotesTags
        profileId={profile.id}
        notes={profile.notes || ""}
        tags={profile.tags || []}
        onSaveNotes={(notes) => patch.mutate({ notes })}
        onSaveTags={(tags) => patch.mutate({ tags })}
      />

      {/* Documents linked to this profile */}
      <DocumentsSection documents={documents} />

      {/* Chat-saved facts (the memories store) — user-level, shown on Self */}
      {isSelf && <MemoriesSection />}

      {/* Activity + Journal */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        <Card className="p-4" data-testid="info-activity">
          <SectionHeading title={`Activity · ${profile.name}`} icon={ActivityIcon} accent={INFO_TONE.activity} count={timeline.length} />
          {timeline.length === 0 ? (
            <p className="text-xs text-muted-foreground">No recent activity.</p>
          ) : (
            <div className="space-y-2">
              {/* An activity row is not a record of its own — it is a tracker
                  entry, an expense, a task or an event that lives on another
                  page and is edited there. These were dead text, so the only
                  way to correct one was to go find it. Each row opens the
                  thing it describes. */}
              {timeline.map((t: any) => {
                const href = timelineRoute(t);
                const row = (
                  <>
                    <span className="text-[11px] font-mono text-muted-foreground w-8 shrink-0">{timeAgo(t.timestamp)}</span>
                    <span className="truncate">{t.title}</span>
                  </>
                );
                if (!href) return <div key={t.id} className="flex items-baseline gap-3 text-sm">{row}</div>;
                return (
                  <div
                    key={t.id}
                    role="button"
                    tabIndex={0}
                    className="flex items-baseline gap-3 text-sm cursor-pointer rounded hover:bg-muted/40 -mx-1 px-1"
                    onClick={() => navigate(href)}
                    onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); navigate(href); } }}
                    data-testid={`info-activity-${t.id}`}
                  >{row}</div>
                );
              })}
            </div>
          )}
        </Card>

        {/* The whole card opens the journal (user report 2026-07-16: "when I
            press that it should show me everything I said"); the button
            deep-links straight into the free-write composer. */}
        <Card
          className="p-4 flex flex-col cursor-pointer hover:bg-muted/30 transition-colors"
          data-testid="info-journal"
          role="button"
          tabIndex={0}
          onClick={() => navigate("/journal")}
          onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") navigate("/journal"); }}
        >
          <SectionHeading
            title="Journal" icon={BookOpen} accent={INFO_TONE.journal}
            // When it was last WRITTEN (updatedAt / createdAt). The bare
            // `date` is midnight UTC of the entry's day: an entry saved minutes
            // ago read "Last 18h ago".
            meta={latestJournal ? `Last ${timeAgo(latestJournal.updatedAt || latestJournal.createdAt || latestJournal.date)} ago` : undefined}
          />
          {latestJournal ? (
            <p className="text-sm italic text-foreground/90 flex-1">"{String(latestJournal.content || "").slice(0, 140)}…"</p>
          ) : (
            <p className="text-xs text-muted-foreground flex-1">No journal entries yet.</p>
          )}
          <div className="mt-3 flex items-center gap-2">
            <Button size="sm" className="h-8 text-xs" onClick={(e) => { e.stopPropagation(); navigate("/journal?new=1"); }} data-testid="info-write-entry">
              <Pencil className="h-3.5 w-3.5 mr-1.5" /> Write entry
            </Button>
            <Button size="sm" variant="outline" className="h-8 text-xs" onClick={(e) => { e.stopPropagation(); navigate("/journal"); }} data-testid="info-view-journal">
              View all
            </Button>
          </div>
        </Card>
      </div>

      {/* ── Danger zone: delete this profile ──────────────────────────────────
          Last on the page and visually separated, because it is the one action
          here that cannot be undone. Hidden for the self profile, which the
          route refuses to delete for the same reason
          (shared/profile-delete.ts). */}
      {deletable.status === "ok" && (
        <Card className="p-4 border-destructive/40" data-testid="info-danger-zone">
          <SectionHeading title="Delete profile" icon={Trash2} accent="0 72% 51%" />
          <p className="text-xs text-muted-foreground max-w-2xl">
            {profileDeleteWarning(profile.name)}
          </p>
          <div className="mt-3">
            <Button
              variant="destructive"
              size="sm"
              className="h-8 gap-1.5 text-xs"
              onClick={() => setConfirmingDelete(true)}
              disabled={deleteProfile.isPending}
              data-testid="info-delete-profile"
            >
              {deleteProfile.isPending
                ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                : <Trash2 className="h-3.5 w-3.5" />}
              Delete {profile.type === "pet" ? "pet" : "profile"}
            </Button>
          </div>
        </Card>
      )}

      <AlertDialog open={confirmingDelete} onOpenChange={(o) => { if (!deleteProfile.isPending) setConfirmingDelete(o); }}>
        <AlertDialogContent data-testid="info-delete-confirm">
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {profile.name}?</AlertDialogTitle>
            <AlertDialogDescription>{profileDeleteWarning(profile.name)}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleteProfile.isPending} data-testid="info-delete-cancel">Keep</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              disabled={deleteProfile.isPending}
              onClick={(e) => { e.preventDefault(); deleteProfile.mutate(); }}
              data-testid="info-delete-confirm-button"
            >
              {deleteProfile.isPending ? "Deleting…" : "Delete everything"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

// ── Documents section ─────────────────────────────────────────────────────────
function DocumentsSection({ documents }: { documents: any[] }) {
  const [viewing, setViewing] = useState<any | null>(null);
  if (!documents || documents.length === 0) return null;
  return (
    <Card className="p-4" data-testid="info-documents">
      <SectionHeading title="Documents" icon={FileText} accent={INFO_TONE.docs} count={documents.length} />
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
        {documents.map((d: any) => (
          <button
            key={d.id}
            onPointerDown={() => prefetchDocument(d.id, d.mimeType)}
            onClick={() => setViewing(d)}
            className="flex items-center gap-2 p-2.5 rounded-lg border hover:border-primary/50 text-left min-w-0"
            data-testid={`info-doc-${d.id}`}
          >
            <FileText className="h-4 w-4 text-muted-foreground shrink-0" />
            <span className="min-w-0">
              <span className="block text-sm font-medium truncate">{d.name}</span>
              <span className="block text-[11px] text-muted-foreground truncate">{d.type || d.mimeType}</span>
            </span>
          </button>
        ))}
      </div>
      {viewing && (
        <DocumentViewerDialog
          open={!!viewing}
          onOpenChange={() => setViewing(null)}
          id={viewing.id}
          name={viewing.name}
          mimeType={viewing.mimeType}
          data={viewing.fileData || ""}
        />
      )}
    </Card>
  );
}

// ── Chat-saved facts (memories store) ─────────────────────────────────────────
function MemoriesSection() {
  const { toast } = useToast();
  const { data: memories } = useQuery<any[]>({
    queryKey: ["/api/memories"],
    queryFn: async () => (await apiRequest("GET", "/api/memories")).json(),
    staleTime: 30_000,
  });

  const update = useMutation({
    mutationFn: async ({ id, value }: { id: string; value: string }) => { await apiRequest("PATCH", `/api/memories/${id}`, { value }); },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["/api/memories"] }),
    onError: (err: Error) => toast({ title: "Failed to save", description: formatApiError(err), variant: "destructive" }),
  });
  const remove = useMutation({
    mutationFn: async (id: string) => { await apiRequest("DELETE", `/api/memories/${id}`); },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["/api/memories"] }),
    onError: (err: Error) => toast({ title: "Failed to remove", description: formatApiError(err), variant: "destructive" }),
  });

  if (!memories || memories.length === 0) return null;

  return (
    <Card className="p-4" data-testid="info-memories">
      <SectionHeading title="Facts from chat" icon={Brain} accent={INFO_TONE.memories} count={memories.length} />
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        {memories.map((m: any) => (
          <FieldCell
            key={m.id}
            label={fieldLabel(m.key || m.category || "note")}
            value={stringifyField(m.value)}
            editable
            onSave={(v) => update.mutate({ id: m.id, value: v })}
            onRemove={() => remove.mutate(m.id)}
          />
        ))}
      </div>
    </Card>
  );
}

// ── Single editable identity cell ────────────────────────────────────────────
function FieldCell({ label, value, editable, onSave, onRemove }: {
  label: string;
  value: string;
  editable: boolean;
  onSave?: (v: string) => void;
  onRemove?: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  // Rule 8: removing a field is destructive, so its X takes two taps — the
  // first arms it ("Remove?"), the second removes. One stray touch on a phone
  // used to delete the field outright (integrity run 2026-11-27), while the
  // characteristic cells on the same page already asked twice (D7).
  const { confirm, isArmed } = useConfirmArm();
  useEffect(() => { setDraft(value); }, [value]);

  if (editing && editable) {
    return (
      <Card className="p-2.5">
        <label className="micro-label text-muted-foreground">{label}</label>
        <div className="flex items-center gap-1 mt-1">
          <Input value={draft} onChange={e => setDraft(e.target.value)} className="h-7 text-xs" autoFocus
            onKeyDown={e => { if (e.key === "Enter") { onSave?.(draft); setEditing(false); } if (e.key === "Escape") { setDraft(value); setEditing(false); } }}
            data-testid={`info-edit-${label}`} />
          <button onClick={() => { onSave?.(draft); setEditing(false); }} className="text-emerald-500" aria-label="Save"><Check className="h-4 w-4" /></button>
          <button onClick={() => { setDraft(value); setEditing(false); }} className="text-muted-foreground" aria-label="Cancel"><X className="h-4 w-4" /></button>
        </div>
      </Card>
    );
  }
  return (
    <Card
      className={`p-2.5 group relative ${editable ? "cursor-pointer hover:border-primary/50" : ""}`}
      onClick={() => editable && setEditing(true)}
      data-testid={`info-cell-${label}`}
    >
      <div className="micro-label text-muted-foreground">{label}</div>
      <div className="text-sm font-medium truncate mt-0.5">{value}</div>
      {onRemove && (
        // ALWAYS VISIBLE. This was `opacity-0 group-hover:opacity-100`, so the
        // delete control only existed under a mouse cursor. Portol is used on a
        // phone, where nothing ever hovers — the X was never rendered visibly
        // and the fields looked permanently undeletable.
        // User, 2026-07-26: "Why won't it let me edit these or delete them".
        // A hit target of 24px keeps it tappable without covering the value.
        <button
          onClick={e => { e.stopPropagation(); confirm("rm", () => onRemove?.()); }}
          className={`absolute top-0.5 right-0.5 h-6 min-w-6 px-1 grid place-items-center rounded-md text-[11px] transition-colors ${isArmed("rm") ? "bg-destructive text-destructive-foreground" : "text-muted-foreground/70 hover:text-destructive hover:bg-destructive/10 active:bg-destructive/20"}`}
          title={isArmed("rm") ? `Tap again to remove ${label}` : undefined}
          data-armed={isArmed("rm") ? "true" : undefined}
          aria-label={`Remove ${label}`}
          data-testid={`info-remove-${label}`}
        >{isArmed("rm") ? "Remove?" : <X className="h-3.5 w-3.5" />}</button>
      )}
    </Card>
  );
}

// ── Notes + tags editor ──────────────────────────────────────────────────────
function NotesTags({ profileId, notes, tags, onSaveNotes, onSaveTags }: {
  profileId: string;
  notes: string;
  tags: string[];
  onSaveNotes: (v: string) => void;
  onSaveTags: (v: string[]) => void;
}) {
  const { toast } = useToast();
  const [editingNotes, setEditingNotes] = useState(false);
  const [addingNote, setAddingNote] = useState(false);
  const [draft, setDraft] = useState(notes);
  const [tagInput, setTagInput] = useState("");
  useEffect(() => { setDraft(notes); }, [notes]);

  // SAVED NOTES — the canonical Note records for this profile, whether they
  // were written here, typed into the composer, or created from chat
  // ("note for Jane: …"). Before this the card showed only `profile.notes`,
  // the free-text scratchpad, so a note created any other way had nowhere to
  // appear and the card read "No notes." beside a note that plainly existed.
  const { data: savedNotes = [] } = useQuery<any[]>({
    queryKey: ["/api/notes", profileId],
    queryFn: async () => (await apiRequest("GET", `/api/notes?profileId=${encodeURIComponent(profileId)}`)).json(),
    enabled: !!profileId,
    staleTime: 30_000,
  });
  const removeNote = useMutation({
    mutationFn: async (id: string) => { await apiRequest("DELETE", `/api/notes/${id}`); },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["/api/notes"] }),
    onError: (err: Error) => toast({
      title: "Couldn't delete note",
      description: formatApiError(err),
      variant: "destructive",
    }),
  });
  // A saved note could be deleted here but never CORRECTED — the only way to
  // fix a typo was to delete it and dictate the whole thing again, or ask chat
  // (which has had update_note all along). Both the title and the body edit in
  // place now.
  const editNote = useMutation({
    mutationFn: async ({ id, title, content }: { id: string; title: string; content: string }) => {
      await apiRequest("PATCH", `/api/notes/${id}`, { title, content });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/notes"] });
      queryClient.invalidateQueries({ queryKey: ["/api/artifacts"] });
    },
    onError: (err: Error) => toast({
      title: "Couldn't save note",
      description: formatApiError(err),
      variant: "destructive",
    }),
  });

  const addTag = () => {
    const t = tagInput.trim();
    if (!t || tags.includes(t)) { setTagInput(""); return; }
    onSaveTags([...tags, t]);
    setTagInput("");
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
      <Card className="p-4" data-testid="info-notes">
        <SectionHeading
          title="Notes" icon={StickyNote} accent={INFO_TONE.notes}
          meta={!editingNotes && !addingNote ? (
            <span className="flex items-center gap-2">
              <button onClick={() => setAddingNote(true)} className="text-xs font-medium text-primary hover:underline" data-testid="info-notes-new">+ New note</button>
              <button onClick={() => setEditingNotes(true)} className="text-muted-foreground hover:text-foreground" aria-label="Edit notes" title="Edit this profile's memo"><Pencil className="h-3.5 w-3.5" /></button>
            </span>
          ) : undefined}
        />
        {/* A NOTE (title + text) is a record of its own: it shows in Notes &
            Artifacts and chat can find it. The memo below is free text on
            this profile only. */}
        {addingNote && (
          <div className="mb-3">
            <NewNoteForm profileId={profileId} onDone={() => setAddingNote(false)} />
          </div>
        )}
        {editingNotes ? (
          <div className="space-y-2">
            <p className="text-[11px] text-muted-foreground">Profile memo — stays on this profile. For a note you want under Notes & Artifacts, use New note.</p>
            <Textarea value={draft} onChange={e => setDraft(e.target.value)} rows={3} className="text-xs" placeholder="Add notes…" data-testid="info-notes-input" />
            <div className="flex gap-2">
              <Button size="sm" className="h-7 text-xs" onClick={() => { onSaveNotes(draft); setEditingNotes(false); }}>Save</Button>
              <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => { setDraft(notes); setEditingNotes(false); }}>Cancel</Button>
            </div>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground whitespace-pre-wrap min-h-[1.5rem]">
            {notes || (savedNotes.length > 0 ? "" : "No notes.")}
          </p>
        )}
        {savedNotes.length > 0 && (
          <div className="mt-3 space-y-2 border-t pt-3">
            {savedNotes.map((n: any) => (
              <SavedNote
                key={n.id}
                note={n}
                onSave={(title, content) => editNote.mutateAsync({ id: n.id, title, content })}
                onRemove={() => removeNote.mutate(n.id)}
                removing={removeNote.isPending && removeNote.variables === n.id}
              />
            ))}
          </div>
        )}
      </Card>

      <Card className="p-4" data-testid="info-tags">
        <SectionHeading title="Tags" icon={Tag} accent={INFO_TONE.tags} count={tags.length} />
        <div className="flex flex-wrap items-center gap-1.5">
          {tags.map(tag => (
            <Badge key={tag} variant="secondary" className="gap-1 text-xs">
              {tag}
              <button onClick={() => onSaveTags(tags.filter(t => t !== tag))} aria-label={`Remove ${tag}`}><X className="h-3 w-3" /></button>
            </Badge>
          ))}
          <Input
            value={tagInput}
            onChange={e => setTagInput(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); addTag(); } }}
            onBlur={addTag}
            placeholder="+ tag"
            className="h-6 w-20 text-xs border-dashed"
            data-testid="info-tag-input"
          />
        </div>
      </Card>
    </div>
  );
}

// ── One saved note, editable in place ────────────────────────────────────────
// Tap the note to edit its title and body; Cmd/Ctrl+Enter or Save commits,
// Escape cancels. Same record `update_note` writes from chat.
function SavedNote({ note, onSave, onRemove, removing = false }: {
  note: any;
  onSave: (title: string, content: string) => Promise<void>;
  onRemove: () => void;
  removing?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(String(note.title || ""));
  const [content, setContent] = useState(String(note.content || ""));
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  useEffect(() => {
    if (editing) return;
    setTitle(String(note.title || ""));
    setContent(String(note.content || ""));
  }, [note.title, note.content, editing]);

  const commit = async () => {
    if (saving) return;
    const t = title.trim();
    const c = content.trim();
    // An empty body would erase the note without saying so — treat it as a
    // cancel and leave the record alone. Deleting is the X, deliberately.
    if (!c) { setContent(String(note.content || "")); setEditing(false); return; }
    if (t !== String(note.title || "") || c !== String(note.content || "")) {
      setSaving(true);
      setSaveError(null);
      try {
        await onSave(t || String(note.title || ""), c);
      } catch (err) {
        setSaveError(formatApiError(err as Error));
        return;
      } finally {
        setSaving(false);
      }
    }
    setEditing(false);
  };
  const cancel = () => {
    if (saving) return;
    setTitle(String(note.title || ""));
    setContent(String(note.content || ""));
    setSaveError(null);
    setEditing(false);
  };

  if (editing) {
    return (
      <div className="space-y-1.5" data-testid={`saved-note-${note.id}`}>
        <Input
          value={title}
          onChange={e => setTitle(e.target.value)}
          placeholder="Title"
          className="h-7 text-xs font-medium"
          autoFocus
          disabled={saving}
          onKeyDown={e => { if (e.key === "Escape") cancel(); }}
          data-testid={`saved-note-title-input-${note.id}`}
        />
        <Textarea
          value={content}
          onChange={e => setContent(e.target.value)}
          rows={3}
          className="text-xs"
          placeholder="Note"
          disabled={saving}
          onKeyDown={e => {
            if (e.key === "Escape") cancel();
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); commit(); }
          }}
          data-testid={`saved-note-content-input-${note.id}`}
        />
        {saveError && (
          <p className="text-xs text-destructive" role="alert" data-testid={`saved-note-error-${note.id}`}>
            {saveError}
          </p>
        )}
        <div className="flex gap-2">
          <Button size="sm" className="h-7 text-xs" onClick={commit} disabled={saving} data-testid={`saved-note-save-${note.id}`}>
            {saving ? "Saving…" : "Save"}
          </Button>
          <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={cancel} disabled={saving}>Cancel</Button>
        </div>
      </div>
    );
  }

  return (
    <div className="group flex items-start justify-between gap-2" data-testid={`saved-note-${note.id}`}>
      <div
        role="button"
        tabIndex={0}
        className="min-w-0 flex-1 text-left cursor-pointer rounded hover:bg-muted/40 -mx-1 px-1"
        onClick={() => setEditing(true)}
        onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setEditing(true); } }}
        aria-label={`Edit note ${note.title}`}
        data-testid={`saved-note-edit-${note.id}`}
      >
        <p className="text-xs font-medium truncate">{note.title}</p>
        <p className="text-xs text-muted-foreground whitespace-pre-wrap">{note.content}</p>
      </div>
      <button
        onClick={onRemove}
        disabled={removing}
        // Always visible: Portol is used on a phone, where nothing hovers.
        className="opacity-60 hover:opacity-100 disabled:opacity-30 text-muted-foreground hover:text-destructive shrink-0 p-0.5"
        aria-label={`Delete note ${note.title}`}
        data-testid={`saved-note-delete-${note.id}`}
      >
        {removing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <X className="h-3.5 w-3.5" />}
      </button>
    </div>
  );
}
