// "Add my car Civic …C" answered "Civic …M already exists with exactly those
// details" — and nothing was saved (equivalence.asset-ownership, preview,
// 2026-11-29). The model had taken a record with a near-identical name for the
// one the person asked to add. No tool ran, and the reply claimed no write, so
// the unbacked-write retry did not fire either: the person was simply told
// their car was already there.
//
// A reply may say a record already exists only for the name the person used.
// When it names one the person never wrote, it is answering a different
// request; the turn gets one more round, told so.
const ADD_RE = /\b(add|adding|create|new|bought|buy|got|purchased|track|record|log|save|register|make)\b/i;
const EXISTS_RE = /\b(already (?:exists?|have|has|on file|in (?:your|the) (?:system|records?|account|list))|is already (?:there|saved|listed|recorded|on file)|already been (?:added|saved|created|recorded))\b/i;

const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** Names the reply singles out: **bold** and "quoted". */
function namesIn(reply: string): string[] {
  const out: string[] = [];
  for (const m of reply.matchAll(/\*\*([^*]{2,80})\*\*|["“]([^"”]{2,80})["”]/g)) out.push((m[1] ?? m[2]).trim());
  return out;
}

/**
 * The record name the reply says already exists when the person, who asked
 * to add something, never wrote that name — else null.
 */
export function existsClaimForAnotherName(message: unknown, reply: unknown): string | null {
  const msg = String(message ?? ""), rep = String(reply ?? "");
  if (!ADD_RE.test(msg) || !EXISTS_RE.test(rep)) return null;
  const m = norm(msg);
  for (const name of namesIn(rep)) {
    const n = norm(name);
    if (n.length < 2 || /^\$?[\d.,\s]+$/.test(name)) continue;
    if (!m.includes(n)) return name;
  }
  return null;
}

export function existsClaimRetryInstruction(claimed: string): string {
  return `[SYSTEM] You told the user "${claimed}" already exists, but the user did not ask about "${claimed}": the name they gave is different, and a name that differs in any character is a different record. Nothing was saved. Do what the user asked now — create the record with the name they gave — or, if you believe it is the same thing, ask them one short question. Do not answer that it already exists.`;
}
