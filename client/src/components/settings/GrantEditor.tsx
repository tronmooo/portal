/**
 * What a connected app may do: one level per category of data, and which
 * profiles it may see (shared/mcp-permissions.ts). Used on the Connect to
 * Portol screen, when making an API key, and when changing a connection.
 *
 * It only edits the grant it is handed (a draft): nothing is written here.
 * A profile list that failed to load is an error with a retry, never "no
 * profiles" (Rule 7).
 */
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { apiRequest } from "@/lib/queryClient";
import { cn } from "@/lib/utils";
import {
  MCP_CATEGORIES, MCP_CATEGORY_INFO, MCP_LEVELS, MCP_LEVEL_INFO, uniformGrant,
  type McpCategory, type McpGrant, type McpLevel,
} from "@shared/mcp-permissions";

interface ProfileRow { id: string; name: string; type?: string }
const PERSON_TYPES = new Set(["self", "person", "pet"]);

const PRESETS: Array<{ level: McpLevel; label: string; hint: string }> = [
  { level: "read", label: "Read only", hint: "Look things up. Change nothing." },
  { level: "write", label: "Read & add", hint: "Also add and change. No deleting." },
  { level: "full", label: "Full access", hint: "Also delete." },
];

function presetOf(grant: McpGrant): McpLevel | "custom" {
  const levels = new Set(MCP_CATEGORIES.map((c) => grant.categories[c]));
  return levels.size === 1 && [...levels][0] !== "none" ? [...levels][0] : "custom";
}

export function GrantEditor({ value, onChange, idPrefix = "grant" }: { value: McpGrant; onChange: (next: McpGrant) => void; idPrefix?: string }) {
  const preset = presetOf(value);
  const limited = value.profiles !== "all";
  const profiles = useQuery<ProfileRow[]>({
    queryKey: ["/api/profiles", "grant-editor"],
    queryFn: async () => (await apiRequest("GET", "/api/profiles")).json(),
    enabled: limited,
    retry: false,
  });
  const people = (profiles.data || []).filter((p) => PERSON_TYPES.has(String(p.type || "")));
  const chosen = new Set(limited ? (value.profiles as string[]) : []);

  const setCategory = (c: McpCategory, level: McpLevel) =>
    onChange({ ...value, categories: { ...value.categories, [c]: level } });
  const toggleProfile = (id: string) => {
    const next = new Set(chosen);
    if (next.has(id)) next.delete(id); else next.add(id);
    onChange({ ...value, profiles: [...next] });
  };

  return (
    <div className="space-y-4" data-testid={`${idPrefix}-editor`}>
      <div className="grid gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Access">
        {PRESETS.map((p) => (
          <button
            key={p.level} type="button" role="radio" aria-checked={preset === p.level}
            onClick={() => onChange({ ...uniformGrant(p.level), profiles: value.profiles })}
            data-testid={`${idPrefix}-preset-${p.level}`}
            className={cn("rounded-md border p-2 text-left transition-colors", preset === p.level ? "border-primary bg-primary/10" : "hover:bg-muted")}
          >
            <span className="block text-sm font-medium">{p.label}</span>
            <span className="block text-xs text-muted-foreground">{p.hint}</span>
          </button>
        ))}
      </div>

      <div className="space-y-1">
        <p className="text-xs font-medium text-muted-foreground">By kind of data{preset === "custom" ? " (custom)" : ""}</p>
        <ul className="divide-y rounded-md border">
          {MCP_CATEGORIES.map((c) => (
            <li key={c} className="flex items-center justify-between gap-3 p-2">
              <div className="min-w-0">
                <Label htmlFor={`${idPrefix}-cat-${c}`} className="text-sm font-medium">{MCP_CATEGORY_INFO[c].label}</Label>
                <p className="text-xs text-muted-foreground">{MCP_CATEGORY_INFO[c].covers}</p>
              </div>
              <select
                id={`${idPrefix}-cat-${c}`} data-testid={`${idPrefix}-cat-${c}`}
                value={value.categories[c]} onChange={(e) => setCategory(c, e.target.value as McpLevel)}
                className="ws-field shrink-0 rounded-md border bg-background px-2 py-1.5 text-sm"
              >
                {MCP_LEVELS.map((l) => <option key={l} value={l}>{MCP_LEVEL_INFO[l].label}</option>)}
              </select>
            </li>
          ))}
        </ul>
      </div>

      <div className="space-y-2">
        <p className="text-xs font-medium text-muted-foreground">Whose records</p>
        <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Whose records">
          <button type="button" role="radio" aria-checked={!limited} data-testid={`${idPrefix}-profiles-all`}
            onClick={() => onChange({ ...value, profiles: "all" })}
            className={cn("rounded-md border p-2 text-left", !limited ? "border-primary bg-primary/10" : "hover:bg-muted")}>
            <span className="block text-sm font-medium">Everyone</span>
            <span className="block text-xs text-muted-foreground">The whole account.</span>
          </button>
          <button type="button" role="radio" aria-checked={limited} data-testid={`${idPrefix}-profiles-some`}
            onClick={() => { if (!limited) onChange({ ...value, profiles: [] }); }}
            className={cn("rounded-md border p-2 text-left", limited ? "border-primary bg-primary/10" : "hover:bg-muted")}>
            <span className="block text-sm font-medium">Only some profiles</span>
            <span className="block text-xs text-muted-foreground">Records of the people you pick, and what they own.</span>
          </button>
        </div>
        {limited && (
          <div className="rounded-md border p-2 space-y-2" data-testid={`${idPrefix}-profile-list`}>
            {profiles.isError ? (
              <div className="flex items-center justify-between gap-2 text-sm">
                <span className="text-destructive">Couldn't load your profiles.</span>
                <Button type="button" variant="outline" size="sm" onClick={() => profiles.refetch()}>Retry</Button>
              </div>
            ) : !profiles.data ? (
              <p className="text-sm text-muted-foreground">Loading…</p>
            ) : people.length === 0 ? (
              <p className="text-sm text-muted-foreground">There are no people or pets in this account to pick from.</p>
            ) : (
              people.map((p) => (
                <label key={p.id} className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={chosen.has(p.id)} onChange={() => toggleProfile(p.id)} data-testid={`${idPrefix}-profile-${p.id}`} />
                  <span className="[overflow-wrap:anywhere]">{p.name}</span>
                </label>
              ))
            )}
            <p className="text-xs text-muted-foreground">
              A connection limited to some profiles works with tasks, calendar, expenses, trackers, habits, notes and documents.
              Account-wide figures (budgets, net worth, bank data) are not offered to it.
              {chosen.size === 0 ? " Pick at least one profile." : ""}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
