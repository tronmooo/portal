import { useEffect, useRef, useState } from "react";
import { apiRequest, queryClient } from "@/lib/queryClient";

/**
 * A profile's AI summary, cached first (server: `?prefer=cached`).
 *
 * The card draws the stored summary at once. When the server marks it `stale`
 * (expired, or written from other figures) or `pending` (none yet), this asks
 * for a fresh one in a SECOND request and writes it into the same cache entry,
 * so the card shows the old text with "Updating summary…" instead of a
 * skeleton for the 4–9 s a generation takes. A failed refresh keeps the text
 * that was there (Rule 7). Reading only: the server's summary cache is its own.
 */
export function summaryUrl(profileId: string, force: boolean): string {
  return `/api/profiles/${profileId}/ai-summary${force ? "?force=true" : "?prefer=cached"}`;
}

export function useAiSummaryRefresh(profileId: string, data: { stale?: boolean; pending?: boolean; generatedAt?: string | null } | undefined): { generating: boolean; failed: boolean } {
  const [generating, setGenerating] = useState(false);
  const [failed, setFailed] = useState(false);
  const askedFor = useRef<string | null>(null);
  const needs = !!profileId && !!data && (data.stale === true || data.pending === true);
  const token = `${profileId}:${data?.generatedAt ?? "none"}`;
  useEffect(() => {
    if (!needs || askedFor.current === token) return;
    askedFor.current = token;
    let live = true;
    setGenerating(true);
    setFailed(false);
    (async () => {
      try {
        const res = await apiRequest("GET", `/api/profiles/${profileId}/ai-summary`);
        const fresh = await res.json();
        // Written even if the card closed meanwhile: the next opening shows it.
        if (fresh && (fresh.summary || fresh.generatedAt)) {
          queryClient.setQueryData(["/api/profiles", profileId, "ai-summary"], fresh);
        }
      } catch {
        if (live) setFailed(true);
      } finally {
        if (live) setGenerating(false);
      }
    })();
    return () => { live = false; };
  }, [needs, token, profileId]);
  return { generating, failed };
}
