// shared/profile-attribution.ts — WHO does each part of a message belong to?
//
// Owner, 2026-12-01 (a screenshot: "Log Yoga" typed while Jane's dashboard
// was open was saved as "Logged yoga for Jane QA"):
//
//   "All AI commands must default to the main user's profile, regardless of
//    which person's dashboard is currently selected. Only record, modify, or
//    delete another person's data when I explicitly identify that person …
//    'I' and 'me' always refer to the main user. 'She' or 'he' refers to the
//    clearly identified person in the conversation. 'We' and 'both' apply to
//    all clearly identified participants. Shared activities create separate
//    entries under each applicable profile … If attribution is genuinely
//    ambiguous, ask before saving the affected entry. Confirm what was
//    recorded and for whom. Centralize this logic."
//
// This module IS that logic, and the only copy of it. It reads a message into
// clauses and names the owner(s) of each one. Every AI door uses it:
//   · the chat's directive to the model           (attributionDirective)
//   · the check before each write runs             (checkWriteAttribution)
//   · the shared-activity fan-out                  (shared/shared-activity.ts)
//   · the one more round when someone was skipped  (missingAttribution)
//   · the confirmation of who got what             (attributionReceipt)
//   · the quick paths that bypass the model        (involvesOthers)
// The other half of the rule — the selected dashboard never supplies an owner
// to an AI write — is `isAiAttributionPath` (the auth middleware runs those
// requests with no dashboard scope) and `runWithoutDashboardScope`
// (server/active-scope-context.ts) inside the engine.
//
// Read conservatively, like every other parse of the user's prose here: what
// the module is sure of becomes a rule; what it is not sure of is left to the
// model, never turned into a refusal. Pure, no I/O.

// ─── Types ───────────────────────────────────────────────────────────────────

export interface AttributionProfile {
  id: string;
  name: string;
  type?: string | null;
  fields?: Record<string, any> | null;
}

export type SubjectKind =
  | "self"        // I / me / my …
  | "named"       // Jane, Jane and Bob, my wife (a known relation)
  | "group"       // we / us / both of us / Jane and I
  | "pronoun"     // she / he / they — resolved
  | "target"      // "log yoga for Jane", "add Jane's weight"
  | "implicit"    // no subject: an imperative or a fragment
  | "unprofiled"; // "my sister" with no profile for her

export interface AttributedClause {
  /** The clause as written. */
  text: string;
  /** Who it belongs to. Empty when ambiguous or about someone with no profile. */
  ownerIds: string[];
  ownerNames: string[];
  subject: SubjectKind;
  /** Two or more owners: one entry EACH. */
  shared: boolean;
  /** Every known person the clause names anywhere ("I fed Rex" names Rex). */
  mentionedIds: string[];
  /** Set when the clause cannot be attributed: ask, do not save it. */
  ambiguous?: { word: string; candidates: string[]; question: string };
}

export interface AttributionPlan {
  self: { id: string; name: string } | null;
  clauses: AttributedClause[];
  /** Every known person this message is about (named, a resolved pronoun, a relation). */
  peopleIds: string[];
  /** Anyone other than the user owns, or might own, part of the message. */
  involvesOthers: boolean;
  /** Clauses that must be asked about before anything is saved for them. */
  ambiguous: AttributedClause[];
}

// ─── Words ───────────────────────────────────────────────────────────────────

const SELF_WORDS = new Set(["i", "me", "myself", "i'm", "i've", "i'd", "i'll"]);
const GROUP_WORDS = new Set(["we", "us", "we've", "we're", "we'd", "we'll"]);
const HE_WORDS = new Set(["he", "him", "he's", "he'd", "he'll"]);
const SHE_WORDS = new Set(["she", "her", "she's", "she'd", "she'll"]);
const THEY_WORDS = new Set(["they", "them", "they're", "they've", "they'd", "they'll"]);
/** Words that may sit inside a subject phrase without naming anyone. */
const SUBJECT_GLUE = new Set(["both", "all", "each", "together", "of", "the", "two", "three", "just", "also", "then", "and", "&", "+", ","]);
/** Words a clause may open with before its subject ("Then I ran…"). */
const LEAD_FILLERS = new Set([
  "then", "also", "so", "and", "but", "plus", "today", "tonight", "yesterday", "earlier", "later", "afterwards",
  "after", "that", "this", "morning", "afternoon", "evening", "oh", "ok", "okay", "well", "and,", "finally", "first",
]);
/** An imperative opener: the clause names its target, if anyone, after it. */
const IMPERATIVE = /^(?:please\s+)?(?:log|add|record|track|save|create|set|note|put|enter|mark|schedule|remind|book|make|start|write|journal|check\s+in|check\s+off)\b/i;

/** Common words that are also first names: only a capitalized mention counts. */
const WORDLIKE_NAMES = new Set([
  "will", "may", "june", "april", "august", "bill", "art", "rose", "grace", "hope", "joy", "mark", "pat", "sue",
  "rob", "jack", "max", "faith", "summer", "dawn", "ray", "frank", "earnest", "chase", "drew", "gene", "guy",
  "jean", "lily", "penny", "rich", "rocky", "sandy", "skip", "sky", "storm", "wade", "angel", "autumn", "holly",
  "honey", "ivy", "iris", "jade", "ruby", "amber", "pearl", "violet", "willow", "river", "sage", "rex", "buddy",
  "lucky", "ginger", "pepper", "oreo", "cookie", "bear", "duke", "king", "prince", "queen", "major", "sunny",
]);

/** Relations a profile can be referred to by ("my wife"), with synonyms. */
const RELATION_SYNONYMS: Record<string, string[]> = {
  wife: ["wife", "spouse", "partner"], husband: ["husband", "spouse", "partner"], spouse: ["spouse", "wife", "husband", "partner"],
  partner: ["partner", "spouse", "wife", "husband", "girlfriend", "boyfriend"],
  girlfriend: ["girlfriend", "partner"], boyfriend: ["boyfriend", "partner"],
  mom: ["mom", "mother", "mum", "mama"], mother: ["mother", "mom", "mum", "mama"], mum: ["mum", "mom", "mother"],
  dad: ["dad", "father", "papa"], father: ["father", "dad", "papa"],
  son: ["son", "child", "kid"], daughter: ["daughter", "child", "kid"], kid: ["kid", "child", "son", "daughter"],
  sister: ["sister", "sibling"], brother: ["brother", "sibling"],
  grandma: ["grandma", "grandmother"], grandpa: ["grandpa", "grandfather"],
  dog: ["dog", "pet"], cat: ["cat", "pet"], roommate: ["roommate"], friend: ["friend"],
};
const RELATION_RE = new RegExp(`^(?:my|our)\\s+(${Object.keys(RELATION_SYNONYMS).join("|")})(?:'s|’s)?$`, "i");

const FEMALE = /^(?:f|female|woman|girl|she|she\/her)$/i;
const MALE = /^(?:m|male|man|boy|he|he\/him)$/i;

// ─── Helpers ─────────────────────────────────────────────────────────────────

const PERSON_LIKE = new Set(["self", "person", "pet"]);
const isPersonLike = (p: AttributionProfile) => PERSON_LIKE.has(String(p.type || "").toLowerCase());
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const uniq = <T,>(xs: T[]) => Array.from(new Set(xs));

function stripLiterals(text: string): string {
  return String(text || "")
    .replace(/"[^"]*"|“[^”]*”/g, " ")
    .replace(/\b[\w.+-]+@[\w.-]+\.\w+\b/g, " ")
    .replace(/\bhttps?:\/\/\S+/gi, " ");
}

interface NameForm { profile: AttributionProfile; form: string; full: boolean }

/** The spellings a profile answers to: its full name and its first name. */
function nameForms(people: AttributionProfile[]): NameForm[] {
  const out: NameForm[] = [];
  for (const p of people) {
    const full = String(p.name || "").trim();
    if (full.length < 2) continue;
    out.push({ profile: p, form: full, full: true });
    const first = full.split(/\s+/)[0];
    if (first && first.length >= 2 && first.toLowerCase() !== full.toLowerCase()) out.push({ profile: p, form: first, full: false });
  }
  // Longest first, so "Jane QA" wins over "Jane".
  return out.sort((a, b) => b.form.length - a.form.length);
}

/** People named in `text` (whole word, possessive allowed), in order of appearance. */
function findNamed(text: string, forms: NameForm[]): Array<{ profile: AttributionProfile; index: number; end: number }> {
  const hits: Array<{ profile: AttributionProfile; index: number; end: number }> = [];
  const taken: Array<[number, number]> = [];
  for (const f of forms) {
    const re = new RegExp(`(^|[^\\p{L}\\p{N}])(${escapeRe(f.form)})(?:'s|’s)?(?=$|[^\\p{L}\\p{N}])`, "giu");
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const start = m.index + m[1].length;
      const word = m[2];
      const end = start + word.length;
      // "will" / "may" / "max" count only when capitalized as a name.
      if (WORDLIKE_NAMES.has(word.toLowerCase()) && !/^\p{Lu}/u.test(word)) continue;
      if (taken.some(([a, b]) => start < b && end > a)) continue;
      taken.push([start, end]);
      hits.push({ profile: f.profile, index: start, end });
    }
  }
  return hits.sort((a, b) => a.index - b.index);
}

function relationOf(p: AttributionProfile): string[] {
  const raw = [p.fields?.relationship, p.fields?.relation, p.fields?.role, p.type === "pet" ? (p.fields?.species || "") : ""]
    .filter((x) => typeof x === "string" && x.trim())
    .map((x) => String(x).trim().toLowerCase());
  return raw;
}

function genderOf(p: AttributionProfile): "f" | "m" | null {
  const g = String(p.fields?.gender ?? p.fields?.sex ?? p.fields?.pronouns ?? "").trim();
  if (FEMALE.test(g)) return "f";
  if (MALE.test(g)) return "m";
  return null;
}

/** "my wife" → the one profile with that relationship, else null (none or several). */
function resolveRelation(word: string, people: AttributionProfile[]): { profile: AttributionProfile | null; known: boolean } {
  const syn = RELATION_SYNONYMS[word.toLowerCase()] || [word.toLowerCase()];
  const hits = people.filter((p) => relationOf(p).some((r) => syn.includes(r)));
  if (hits.length === 1) return { profile: hits[0], known: true };
  return { profile: null, known: hits.length > 1 };
}

const tokenize = (s: string) => (s.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*|[,&+]/gu) || []);

// ─── Clause splitting ────────────────────────────────────────────────────────

interface Subject {
  kind: SubjectKind | null;
  /** Atoms in the subject phrase. */
  self: boolean;
  group: boolean;
  people: AttributionProfile[];
  pronoun: "she" | "he" | "they" | null;
  unprofiled: boolean;
  /** Characters of the clause the subject used (so the rest is the predicate). */
  length: number;
  /** A possessive subject ("Jane's weight is 130"). */
  possessive: boolean;
}

/**
 * Read the subject phrase at the start of `text`. Returns kind null when the
 * clause opens with no subject (an imperative, a fragment).
 */
function readSubject(text: string, forms: NameForm[], people: AttributionProfile[]): Subject {
  const empty: Subject = { kind: null, self: false, group: false, people: [], pronoun: null, unprofiled: false, length: 0, possessive: false };
  let rest = text.replace(/^\s+/, "");
  let consumed = text.length - rest.length;
  // Skip lead fillers ("Then", "Also", "This morning").
  for (;;) {
    const m = rest.match(/^([\p{L}']+)[,]?\s+/u);
    if (!m || !LEAD_FILLERS.has(m[1].toLowerCase())) break;
    rest = rest.slice(m[0].length); consumed += m[0].length;
  }
  const sub: Subject = { ...empty };
  let atoms = 0;
  let used = consumed;
  for (;;) {
    const head = rest;
    // A known name ("Jane", "Jane QA", "Jane's").
    const named = findNamed(head, forms).find((h) => h.index === 0);
    if (named) {
      const after = head.slice(named.end);
      const poss = /^(?:'s|’s)/.test(after);
      sub.people.push(named.profile);
      if (poss) sub.possessive = true;
      const step = named.end + (poss ? 2 : 0);
      rest = head.slice(step); used += step; atoms++;
    } else {
      // "my wife" / "our dog".
      const rel = head.match(/^((?:my|our)\s+([\p{L}]+))(?:'s|’s)?(?=[\s,.!?]|$)/iu);
      if (rel && RELATION_RE.test(rel[1])) {
        const r = resolveRelation(rel[2], people);
        if (r.profile) sub.people.push(r.profile);
        else sub.unprofiled = true;
        const step = rel[0].length;
        if (/(?:'s|’s)$/.test(rel[0])) sub.possessive = true;
        rest = head.slice(step); used += step; atoms++;
      } else {
        const w = head.match(/^([\p{L}'’]+)/u);
        const word = w ? w[1].toLowerCase().replace(/’/g, "'") : "";
        if (SELF_WORDS.has(word) && word !== "me" || (word === "me" && atoms > 0) || (word === "me" && /^me\s+(?:and|&)\s/i.test(head))) {
          sub.self = true; rest = head.slice(w![1].length); used += w![1].length; atoms++;
        } else if (GROUP_WORDS.has(word)) {
          sub.group = true; rest = head.slice(w![1].length); used += w![1].length; atoms++;
        } else if (SHE_WORDS.has(word) && word !== "her") {
          sub.pronoun = "she"; rest = head.slice(w![1].length); used += w![1].length; atoms++;
        } else if (HE_WORDS.has(word) && word !== "him") {
          sub.pronoun = "he"; rest = head.slice(w![1].length); used += w![1].length; atoms++;
        } else if (THEY_WORDS.has(word) && word !== "them") {
          sub.pronoun = "they"; rest = head.slice(w![1].length); used += w![1].length; atoms++;
        } else if (word === "both" && /^both\s+of\s+(us|them)\b/i.test(head)) {
          const m2 = head.match(/^both\s+of\s+(us|them)\b/i)!;
          if (m2[1].toLowerCase() === "us") sub.group = true; else sub.pronoun = "they";
          rest = head.slice(m2[0].length); used += m2[0].length; atoms++;
        } else if (/^(?:the\s+(?:two|three)|all)\s+of\s+us\b/i.test(head)) {
          const m2 = head.match(/^(?:the\s+(?:two|three)|all)\s+of\s+us\b/i)!;
          sub.group = true; rest = head.slice(m2[0].length); used += m2[0].length; atoms++;
        } else {
          break;
        }
      }
    }
    // Glue between atoms: "and", ",", "&", then optional both/all/each/together.
    const glue = rest.match(/^\s*(?:,\s*)?(?:(?:and|&|\+)\s+)?/i);
    const g = glue ? glue[0] : "";
    const next = rest.slice(g.length);
    const continues = g.trim().length > 0 && next.length > 0 && (() => {
      // Only continue when what follows the glue is another subject atom.
      const probe = readSubjectAtomStart(next, forms);
      return probe;
    })();
    if (!continues) break;
    rest = next; used += g.length;
  }
  if (atoms === 0) return empty;
  // "both" / "all" / "each" / "together" right after the subject phrase.
  const tail = rest.match(/^\s*(?:both|all|each|together)\b/i);
  if (tail) { used += tail[0].length; rest = rest.slice(tail[0].length); if (sub.people.length + (sub.self ? 1 : 0) >= 2 || sub.self) sub.group = sub.group || sub.self && sub.people.length > 0; }
  // A subject must be followed by a predicate.
  if (!/\S/.test(rest)) return empty;
  // "Jane and I" is a group of named participants; "we" is the identified group.
  const n = sub.people.length + (sub.self ? 1 : 0);
  sub.kind = sub.group || n >= 2 ? (sub.self || sub.group ? "group" : "named")
    : sub.self ? "self"
    : sub.people.length === 1 ? "named"
    : sub.pronoun ? "pronoun"
    : sub.unprofiled ? "unprofiled"
    : null;
  if (sub.kind === null) return empty;
  sub.length = used;
  return sub;
}

/** Does `text` start with something that reads as a subject atom? */
function readSubjectAtomStart(text: string, forms: NameForm[]): boolean {
  if (findNamed(text, forms).some((h) => h.index === 0)) return true;
  if (/^(?:my|our)\s+[\p{L}]+/iu.test(text) && RELATION_RE.test((text.match(/^(?:my|our)\s+[\p{L}]+/iu) || [""])[0])) return true;
  const w = (text.match(/^([\p{L}'’]+)/u) || ["", ""])[1].toLowerCase().replace(/’/g, "'");
  return SELF_WORDS.has(w) || GROUP_WORDS.has(w) || (SHE_WORDS.has(w) && w !== "her") || (HE_WORDS.has(w) && w !== "him") || (THEY_WORDS.has(w) && w !== "them");
}

const SUBJECT_ONLY_WORDS = new Set([...SELF_WORDS, ...GROUP_WORDS, "she", "he", "they", "both", "all", "each", "of", "the", "two", "three", "and", "&", "+", ",", "my", "our", "then", "also", "so"]);
/** "Jane", "Me", "Jane, Bob" — words that could only be the start of a subject. */
function isOnlySubjectPhrase(text: string, forms: NameForm[]): boolean {
  let rest = text;
  for (const h of findNamed(text, forms).reverse()) rest = rest.slice(0, h.index) + " " + rest.slice(h.end).replace(/^(?:'s|’s)/, "");
  const words = tokenize(rest).map((w) => w.toLowerCase().replace(/’/g, "'"));
  return words.every((w) => SUBJECT_ONLY_WORDS.has(w) || RELATION_SYNONYMS[w] !== undefined);
}

/** Sentences, then clauses at a conjunction where a NEW subject begins. */
function splitClauses(message: string, forms: NameForm[], people: AttributionProfile[]): string[] {
  const sentences = stripLiterals(message)
    .split(/(?<=[.!?;])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const out: string[] = [];
  const JOIN = /\s*(?:,\s*(?:and|but|while|then|so|plus)?|;|\s(?:and|but|while|whereas|then|plus))\s+/gi;
  for (const sentence of sentences) {
    let start = 0;
    let m: RegExpExecArray | null;
    JOIN.lastIndex = 0;
    const cuts: number[] = [];
    const cutEnds: number[] = [];
    while ((m = JOIN.exec(sentence))) {
      const left = sentence.slice(start, m.index).trim();
      const right = sentence.slice(m.index + m[0].length);
      if (!left || !right) continue;
      const rs = readSubject(right, forms, people);
      if (!rs.kind) continue;
      // The left side must be more than a subject itself ("Jane and I both…").
      if (isOnlySubjectPhrase(left, forms)) continue;
      cuts.push(m.index); cutEnds.push(m.index + m[0].length);
      start = m.index + m[0].length;
    }
    let from = 0;
    cuts.forEach((c, i) => { out.push(sentence.slice(from, c).trim()); from = cutEnds[i]; });
    out.push(sentence.slice(from).trim());
  }
  return out.map((c) => c.replace(/[.!?;,]+$/, "").trim()).filter((c) => /[\p{L}\p{N}]/u.test(c));
}

// ─── The plan ────────────────────────────────────────────────────────────────

export interface PlanInput {
  message: string;
  profiles: ReadonlyArray<AttributionProfile>;
  /** Recent turns, oldest first. Only USER turns are read for a pronoun. */
  history?: ReadonlyArray<{ role: string; content: string }>;
}

/** The people (not self) the most recent user turn that names anyone names. */
function peopleFromHistory(history: PlanInput["history"], forms: NameForm[], selfId: string | null): AttributionProfile[] {
  const turns = (history || []).filter((t) => t?.role === "user" && typeof t.content === "string");
  for (let i = turns.length - 1; i >= 0; i--) {
    const hits = uniq(findNamed(stripLiterals(turns[i].content), forms).map((h) => h.profile)).filter((p) => p.id !== selfId);
    if (hits.length > 0) return hits;
  }
  return [];
}

export function planAttribution(input: PlanInput): AttributionPlan {
  const profiles = (input.profiles || []).filter((p) => p && p.id && p.name);
  const selfP = profiles.find((p) => String(p.type || "").toLowerCase() === "self") || null;
  const self = selfP ? { id: selfP.id, name: selfP.name } : null;
  const people = profiles.filter(isPersonLike);
  const others = people.filter((p) => p.id !== selfP?.id);
  const forms = nameForms(people);
  const message = String(input.message || "");
  const text = stripLiterals(message);

  // Everyone the message names, in order (self's own name counts as self).
  const namedInMessage = uniq(findNamed(text, forms).map((h) => h.profile));
  // "my wife" anywhere in the message.
  const relationHits: AttributionProfile[] = [];
  for (const m of Array.from(text.matchAll(/\b(?:my|our)\s+([\p{L}]+)/giu))) {
    if (!RELATION_SYNONYMS[m[1].toLowerCase()]) continue;
    const r = resolveRelation(m[1], others);
    if (r.profile && !relationHits.includes(r.profile)) relationHits.push(r.profile);
  }
  const identifiedOthers = uniq([...namedInMessage, ...relationHits]).filter((p) => p.id !== selfP?.id);
  let historyOthers: AttributionProfile[] | null = null;
  const fromHistory = () => (historyOthers ??= peopleFromHistory(input.history, forms, selfP?.id ?? null));

  const clauses: AttributedClause[] = [];
  const seenSoFar: AttributionProfile[] = [];
  let previousOwners: AttributionProfile[] | null = null;

  const selfList = selfP ? [selfP] : [];
  for (const raw of splitClauses(message, forms, people)) {
    const subject = readSubject(raw, forms, people);
    const mentioned = uniq([...findNamed(raw, forms).map((h) => h.profile)]);
    for (const m of Array.from(raw.matchAll(/\b(?:my|our)\s+([\p{L}]+)/giu))) {
      const r = RELATION_SYNONYMS[m[1].toLowerCase()] ? resolveRelation(m[1], others) : null;
      if (r?.profile && !mentioned.includes(r.profile)) mentioned.push(r.profile);
    }
    for (const p of mentioned) if (!seenSoFar.includes(p)) seenSoFar.push(p);

    let owners: AttributionProfile[] = [];
    let kind: SubjectKind = "implicit";
    let ambiguous: AttributedClause["ambiguous"] | undefined;

    const resolvePronoun = (pronoun: "she" | "he" | "they"): AttributionProfile[] | null => {
      // Candidates: the people identified in this message before or in this
      // clause; failing that, the message as a whole; failing that, the last
      // user turn that named anyone.
      const pools = [seenSoFar.filter((p) => p.id !== selfP?.id), identifiedOthers, fromHistory()];
      for (const pool of pools) {
        if (pool.length === 0) continue;
        if (pronoun === "they") return pool;
        if (pool.length === 1) return pool;
        // Several people: a recorded gender settles it only when it leaves
        // exactly one person "she" (or "he") could be.
        const want = pronoun === "she" ? "f" : "m";
        const plausible = pool.filter((p) => { const g = genderOf(p); return g === null || g === want; });
        if (plausible.length === 1) return plausible;
        return null; // several plausible: ambiguous
      }
      return null;
    };

    // "I gave her flowers", "fed him": an object pronoun MENTIONS that person
    // (they may own a record of it), without making them the subject.
    {
      const obj = raw.slice(subject.length || 0).match(/\b(her|hers|him|his|them|their)\b/i);
      if (obj) {
        const w = obj[1].toLowerCase();
        const hit = resolvePronoun(w === "her" || w === "hers" ? "she" : w === "him" || w === "his" ? "he" : "they");
        for (const p of hit || []) if (!mentioned.includes(p)) mentioned.push(p);
      }
    }

    if (subject.kind === "self") {
      owners = selfList; kind = "self";
    } else if (subject.kind === "group") {
      kind = "group";
      if (subject.group) {
        // "we" / "both of us": the user and everyone clearly identified.
        const group = identifiedOthers.length > 0 ? identifiedOthers : fromHistory();
        owners = uniq([...selfList, ...subject.people, ...group]);
      } else {
        owners = uniq([...(subject.self ? selfList : []), ...subject.people]);
      }
    } else if (subject.kind === "named") {
      kind = "named";
      owners = subject.people;
    } else if (subject.kind === "pronoun") {
      kind = "pronoun";
      const hit = resolvePronoun(subject.pronoun!);
      if (hit && hit.length > 0) owners = hit;
      else {
        const word = raw.trim().split(/\s+/)[0].toLowerCase();
        const candidates = uniq([...seenSoFar, ...identifiedOthers, ...fromHistory()]).filter((p) => p.id !== selfP?.id).map((p) => p.name);
        ambiguous = {
          word,
          candidates,
          question: candidates.length > 1
            ? `Who is "${word}" in "${raw}" — ${candidates.slice(0, -1).join(", ")} or ${candidates[candidates.length - 1]}?`
            : `Who is "${word}" in "${raw}"?`,
        };
      }
    } else if (subject.kind === "unprofiled") {
      kind = "unprofiled";
      owners = [];
    } else {
      // No subject. "Log yoga for Jane" / "add Jane's weight" names a target;
      // anything else is the user's — or, for a fragment that continues a
      // sentence ("…and played golf"), the previous clause's owners.
      if (IMPERATIVE.test(raw.trim())) {
        const target = raw.match(/\bfor\s+(.+)$/i);
        const targetPeople = target ? findNamed(target[1], forms).map((h) => h.profile) : [];
        const possessive = findNamed(raw, forms).filter((h) => /^(?:'s|’s)/.test(raw.slice(h.end))).map((h) => h.profile);
        const tp = uniq([...targetPeople, ...possessive]).filter((p) => p.id !== selfP?.id);
        // "for him/her"
        const pron = !tp.length && target ? target[1].match(/^\s*(her|him|them)\b/i) : null;
        if (tp.length > 0) { owners = tp; kind = "target"; }
        else if (pron) {
          const hit = resolvePronoun(pron[1].toLowerCase() === "her" ? "she" : pron[1].toLowerCase() === "him" ? "he" : "they");
          if (hit && hit.length) { owners = hit; kind = "target"; }
          else ambiguous = { word: pron[1].toLowerCase(), candidates: [], question: `Who is "${pron[1]}" in "${raw}"?` };
        } else { owners = selfList; kind = "implicit"; }
      } else if (previousOwners && clauses.length > 0) {
        owners = previousOwners;
        kind = "implicit";
      } else {
        owners = selfList; kind = "implicit";
      }
    }

    owners = uniq(owners);
    if (!ambiguous) previousOwners = owners;
    for (const p of owners) if (!seenSoFar.includes(p)) seenSoFar.push(p);
    clauses.push({
      text: raw,
      ownerIds: owners.map((p) => p.id),
      ownerNames: owners.map((p) => p.name),
      subject: kind,
      shared: owners.length > 1,
      mentionedIds: uniq([...mentioned, ...owners]).map((p) => p.id),
      ...(ambiguous ? { ambiguous } : {}),
    });
  }

  const peopleIds = uniq([
    ...identifiedOthers.map((p) => p.id),
    ...clauses.flatMap((c) => c.ownerIds),
    ...clauses.flatMap((c) => c.mentionedIds),
  ]).filter((id) => id !== selfP?.id);
  const ambiguousClauses = clauses.filter((c) => c.ambiguous);
  return {
    self,
    clauses,
    peopleIds,
    involvesOthers: peopleIds.length > 0 || ambiguousClauses.length > 0 || clauses.some((c) => c.subject === "unprofiled"),
    ambiguous: ambiguousClauses,
  };
}

// ─── Matching a write to the clause it records ──────────────────────────────

const STOP = new Set([
  "the", "a", "an", "and", "or", "of", "for", "to", "in", "on", "at", "with", "my", "our", "her", "his", "their",
  "i", "we", "she", "he", "they", "me", "us", "both", "all", "each", "together", "just", "also", "then", "today",
  "this", "that", "was", "were", "is", "are", "did", "had", "have", "has", "got", "some", "about", "around",
  "minutes", "minute", "mins", "min", "hours", "hour", "hrs", "hr", "log", "logged", "add", "record", "track",
  "entry", "tracker", "please", "for", "one", "two", "three", "bottle", "glass", "cup", "cups", "piece", "slice",
]);
const IRREGULAR: Record<string, string> = {
  ran: "run", running: "run", runs: "run", jog: "run", jogged: "run", jogging: "run", ate: "eat", eaten: "eat",
  drank: "drink", drunk: "drink", drinks: "drink", swam: "swim", swimming: "swim", rode: "ride", riding: "ride",
  slept: "sleep", sleeping: "sleep", went: "go", took: "take", taken: "take", lifted: "lift", lifting: "lift",
  biked: "bike", biking: "bike", cycled: "bike", cycling: "bike", cycle: "bike", walked: "walk", walking: "walk",
  hiked: "hike", hiking: "hike", meditated: "meditate", meditation: "meditate", weighed: "weight", weigh: "weight",
  played: "play", golfing: "golf", hydration: "drink", water: "drink", yoga: "yoga", sleep: "sleep",
};
function stem(word: string): string {
  const w = word.toLowerCase().replace(/[’']s$/, "").replace(/[^a-z0-9]/g, "");
  if (!w) return "";
  if (IRREGULAR[w]) return IRREGULAR[w];
  let s = w;
  if (s.length > 5 && s.endsWith("ing")) s = s.slice(0, -3);
  else if (s.length > 4 && s.endsWith("ed")) s = s.slice(0, -2);
  else if (s.length > 3 && s.endsWith("es") && !s.endsWith("ses")) s = s.slice(0, -2);
  else if (s.length > 3 && s.endsWith("s") && !s.endsWith("ss")) s = s.slice(0, -1);
  if (s.length > 3 && s[s.length - 1] === s[s.length - 2]) s = s.slice(0, -1);
  return IRREGULAR[s] || s;
}
function contentStems(text: string, exclude: ReadonlySet<string> = new Set()): Set<string> {
  const out = new Set<string>();
  for (const t of tokenize(text)) {
    const lc = t.toLowerCase();
    if (lc.length < 3 || STOP.has(lc) || exclude.has(lc) || /^\d/.test(lc)) continue;
    const s = stem(lc);
    if (s.length >= 3) out.add(s);
  }
  return out;
}

/** The words a write is ABOUT: its tracker, item, title, description. */
export function writeDescriptor(input: Record<string, any> | null | undefined): string {
  const i = input || {};
  const v = (i.values && typeof i.values === "object") ? i.values : {};
  const generic = /^(nutrition|food|meals?|diet|calories)$/i.test(String(i.trackerName || "").trim());
  return [
    generic && (v.item || v.food) ? "" : i.trackerName,
    v.item, v.food, v.activity, v.name, v.exercise, v.type,
    i.title, i.description, i.name, i.habitName, i.medicationName, i.medication, i.item, i.source, i.vendor,
  ].filter((x) => typeof x === "string" && x.trim()).join(" ");
}

/** Clauses the write is about (best word overlap; ties all count). */
export function clausesForWrite(plan: AttributionPlan, descriptor: string, nameWords: ReadonlySet<string> = new Set()): AttributedClause[] {
  const want = contentStems(descriptor, nameWords);
  if (want.size === 0) return [];
  let best = 0;
  let hits: AttributedClause[] = [];
  for (const c of plan.clauses) {
    const have = contentStems(c.text, nameWords);
    let n = 0;
    want.forEach((w) => { if (have.has(w)) n++; });
    if (n === 0) continue;
    if (n > best) { best = n; hits = [c]; } else if (n === best) hits.push(c);
  }
  return hits;
}

function nameWordsOf(profiles: ReadonlyArray<AttributionProfile>): Set<string> {
  const s = new Set<string>();
  for (const p of profiles) for (const w of String(p.name || "").toLowerCase().split(/\s+/)) if (w) s.add(w);
  return s;
}

// ─── The write check ────────────────────────────────────────────────────────

/** Tools that write a record that BELONGS to someone. */
export const OWNED_WRITE_TOOLS: ReadonlySet<string> = new Set([
  "log_tracker_entry", "log_medication_dose", "skip_medication_dose", "checkin_habit",
  "create_expense", "log_income", "create_task", "create_event", "journal_entry", "append_journal_entry",
  "create_note", "create_goal", "create_habit", "create_tracker",
]);
/** Records of what a body DID: filing one under the user when the sentence says someone else did it is wrong. */
const ACTIVITY_TOOLS: ReadonlySet<string> = new Set(["log_tracker_entry", "log_medication_dose", "checkin_habit"]);

export interface WriteOwner { id: string; name: string; isSelf: boolean }

export interface AttributionViolation {
  code: "ATTRIBUTION_MISMATCH" | "ATTRIBUTION_AMBIGUOUS" | "ATTRIBUTION_NOT_NAMED";
  error: string;
  /** Who the message says it belongs to (names), when known. */
  expected: string[];
}

/**
 * Is this write filed under the person the message says it belongs to?
 *
 * `owner` is the profile the call would write to (null when the call names a
 * thing — an asset, a vehicle — or a name that does not resolve: other gates
 * own those). Refuses only what the message settles:
 *   · a person the message never identifies (the selected dashboard, an
 *     earlier topic) — "Log yoga" is the user's;
 *   · a clause attributed to someone else ("She played golf" is Jane's, not
 *     the user's, and "I ran" is not Jane's);
 *   · a clause whose "she" / "he" could be more than one person — ask.
 * Money keeps the user as a valid owner whatever the sentence: who PAID is
 * not who the purchase was about.
 */
export function checkWriteAttribution(
  plan: AttributionPlan,
  tool: string,
  input: Record<string, any> | null | undefined,
  owner: WriteOwner | null,
  profiles: ReadonlyArray<AttributionProfile> = [],
): AttributionViolation | null {
  if (!OWNED_WRITE_TOOLS.has(tool) || !owner) return null;
  const matched = clausesForWrite(plan, writeDescriptor(input), nameWordsOf(profiles));
  const nameFor = (ids: string[]) => ids.map((id) => profiles.find((p) => p.id === id)?.name || (id === plan.self?.id ? plan.self?.name : id)).filter(Boolean) as string[];
  const who = (names: string[], ids: string[]) => names.map((n, k) => (ids[k] === plan.self?.id ? "the user" : n)).join(" and ");

  if (matched.length > 0) {
    const sure = matched.filter((c) => !c.ambiguous && c.subject !== "unprofiled");
    if (sure.length === 0) {
      const amb = matched.find((c) => c.ambiguous);
      if (amb) {
        return {
          code: "ATTRIBUTION_AMBIGUOUS",
          error: `ATTRIBUTION_AMBIGUOUS: "${amb.text}" could be about more than one person. Nothing was saved for it. Ask the user: ${amb.ambiguous!.question}`,
          expected: amb.ambiguous!.candidates,
        };
      }
      return null; // about someone with no profile: other gates and Rule 13 decide.
    }
    const owners = uniq(sure.flatMap((c) => c.ownerIds));
    const allowed = new Set(uniq(sure.flatMap((c) => [...c.ownerIds, ...c.mentionedIds])));
    if (allowed.has(owner.id)) return null;
    if (owner.isSelf) {
      // Money and plans may stay with the user; a body's activity may not.
      if (!ACTIVITY_TOOLS.has(tool) || owners.length === 0) return null;
      if (sure.every((c) => c.subject === "implicit")) return null;
    }
    const names = nameFor(owners);
    const forProfiles = owners.filter((id) => id !== plan.self?.id).map((id) => nameFor([id])[0]);
    return {
      code: "ATTRIBUTION_MISMATCH",
      error: `ATTRIBUTION_MISMATCH: the message says "${sure[0].text}" is ${who(names, owners)}'s, not ${owner.isSelf ? "the user's" : owner.name + "'s"}. Nothing was saved. `
        + (forProfiles.length > 0
          ? `Call again with forProfile:"${forProfiles[0]}"${owners.includes(plan.self?.id || "") ? " (and once more with no forProfile for the user)" : ""}.`
          : `Call again with NO forProfile — it is the user's own.`),
      expected: names,
    };
  }

  // The write matches no clause. A person the message never identifies is
  // not an owner — the open dashboard is not an instruction.
  if (!owner.isSelf && !plan.peopleIds.includes(owner.id)) {
    return {
      code: "ATTRIBUTION_NOT_NAMED",
      error: `ATTRIBUTION_NOT_NAMED: the message does not name ${owner.name}, so this is the user's own record. Nothing was saved. Call again with NO forProfile. `
        + `(Which dashboard the user has open never decides whose record it is.)`,
      expected: plan.self ? [plan.self.name] : [],
    };
  }
  return null;
}

// ─── Coverage: someone the message names got nothing ────────────────────────

/** A clause reports something that happened (a number, or a doing word). */
const REPORT_SIGNAL = /\b\d|\b(?:ran|run|walked|played|ate|drank|had|slept|swam|took|did|lifted|rode|biked|hiked|cycled|meditated|weighed|jogged|practiced|practised|stretched|danced|climbed|rowed|skated|skied|surfed|golfed|worked out|finished)\b/i;

export interface AttributedWrite {
  tool: string;
  ownerId: string;
  descriptor: string;
}

/**
 * Clauses whose owner(s) got NO record this turn, though the turn did record
 * things — for one more round, never a guess at what to write. Only activity
 * reports count; money and plans are not "shared" by being mentioned.
 */
export function missingAttribution(
  plan: AttributionPlan,
  writes: ReadonlyArray<AttributedWrite>,
  profiles: ReadonlyArray<AttributionProfile> = [],
): Array<{ clause: AttributedClause; missing: string[] }> {
  if (writes.length === 0) return [];
  const words = nameWordsOf(profiles);
  const out: Array<{ clause: AttributedClause; missing: string[] }> = [];
  for (const c of plan.clauses) {
    if (c.ambiguous || c.ownerIds.length === 0 || !REPORT_SIGNAL.test(c.text)) continue;
    // Only clauses about someone OTHER than the user (alone or shared): the
    // user's own clauses are the model's ordinary job and never re-asked.
    if (c.ownerIds.every((id) => id === plan.self?.id)) continue;
    const covering = writes.filter((w) => clausesForWrite(plan, w.descriptor, words).includes(c));
    if (covering.length > 0) {
      // Money and plans: recorded is recorded — who PAID may be the user.
      if (covering.every((w) => !ACTIVITY_TOOLS.has(w.tool))) continue;
      // A shared clause with one half written is the fan-out's job.
      if (c.shared) continue;
    }
    const missing = c.ownerIds.filter((id) => !covering.some((w) => w.ownerId === id));
    if (missing.length > 0) out.push({ clause: c, missing });
  }
  return out;
}

export function missingAttributionInstruction(
  plan: AttributionPlan,
  gaps: ReturnType<typeof missingAttribution>,
  profiles: ReadonlyArray<AttributionProfile>,
): string {
  const name = (id: string) => (id === plan.self?.id ? "the user (no forProfile)" : `forProfile:"${profiles.find((p) => p.id === id)?.name || id}"`);
  const lines = gaps.map((g) => `- "${g.clause.text}" → ${g.missing.map(name).join(" and ")}`);
  return `[WHO] Nothing was recorded yet for these parts of the message:\n${lines.join("\n")}\n`
    + `Record each one now if it is something to log (one entry per person), and do NOT repeat what you already recorded. `
    + `If a part is not something to record, just say so in your reply.`;
}

// ─── The directive handed to the model ───────────────────────────────────────

/**
 * The [WHO] lines appended to the user's turn. Null when every part of the
 * message is the user's own and nothing is ambiguous — the server default
 * already files those under the user.
 */
export function attributionDirective(plan: AttributionPlan): string | null {
  if (!plan.involvesOthers) return null;
  const selfName = plan.self?.name ? `"${plan.self.name}"` : "the account holder";
  const lines: string[] = [
    `[WHO] Server-resolved attribution for this message — follow it. "I", "me", "my" = the user (${selfName}): their records take NO forProfile. `
      + `Which person's dashboard is open in the app NEVER decides whose record it is.`,
  ];
  for (const c of plan.clauses) {
    if (c.ambiguous) {
      lines.push(`- "${c.text}" → UNCLEAR. Do NOT save it. Ask: ${c.ambiguous.question}`);
      continue;
    }
    if (c.subject === "unprofiled") {
      lines.push(`- "${c.text}" → about someone with no profile here: do not file it under the user as their own.`);
      continue;
    }
    if (c.ownerIds.length === 0) continue;
    const parts = c.ownerIds.map((id, k) => (id === plan.self?.id ? "the user (no forProfile)" : `${c.ownerNames[k]} (forProfile:"${c.ownerNames[k]}")`));
    lines.push(`- "${c.text}" → ${parts.join(" AND ")}${c.shared ? " — a SEPARATE entry for EACH person" : ""}.`);
  }
  lines.push(`After saving, say what was recorded for each person.`);
  return lines.join("\n");
}

// ─── The confirmation ────────────────────────────────────────────────────────

export interface ReceiptWrite { ownerId: string | null; ownerName?: string | null; label: string }

/**
 * "Recorded for you: Pizza, Running. For Jane QA: Pizza, Golf." — appended to
 * a reply that does not already say whose records it wrote. Null when every
 * write is the user's own (the ordinary case needs no names).
 */
export function attributionReceipt(
  reply: string,
  writes: ReadonlyArray<ReceiptWrite>,
  self: { id: string; name: string } | null,
  opts: { force?: boolean } = {},
): string | null {
  const groups = new Map<string, { name: string; isSelf: boolean; labels: string[] }>();
  for (const w of writes) {
    const isSelf = !w.ownerId || w.ownerId === self?.id;
    const key = isSelf ? "__self" : String(w.ownerId);
    const g = groups.get(key) || { name: isSelf ? "you" : String(w.ownerName || "someone"), isSelf, labels: [] };
    const label = String(w.label || "").trim();
    if (label && !g.labels.includes(label)) g.labels.push(label);
    groups.set(key, g);
  }
  const others = Array.from(groups.values()).filter((g) => !g.isSelf);
  if (others.length === 0) return null;
  const text = String(reply || "");
  if (/\brecorded for\b/i.test(text)) return null;
  // The reply already names every other person it wrote for, and the server
  // added nothing behind it: enough said.
  const named = (n: string) => new RegExp(`\\b${escapeRe(n.split(/\s+/)[0])}`, "i").test(text);
  if (!opts.force && others.every((g) => named(g.name))) return null;
  const order = Array.from(groups.values()).sort((a, b) => (a.isSelf === b.isSelf ? 0 : a.isSelf ? -1 : 1));
  return order.map((g, k) => `${k === 0 ? "Recorded for" : "For"} ${g.name}: ${g.labels.join(", ") || "1 item"}.`).join(" ");
}

// ─── Doors ───────────────────────────────────────────────────────────────────

/**
 * Requests whose writes are decided by an AI reading the user's words. The
 * auth middleware runs them with NO dashboard scope, so a record the words do
 * not attribute to someone is the user's — never whoever's dashboard is open.
 * (Manual forms keep the scope default: their owner is on screen.)
 */
export const AI_ATTRIBUTION_PATHS: readonly string[] = [
  "/api/chat",
  "/api/chat/confirm-extraction",
  "/api/nutrition/log-scan",
];

export function isAiAttributionPath(path: string | null | undefined): boolean {
  const p = String(path || "").split("?")[0].replace(/\/+$/, "");
  return AI_ATTRIBUTION_PATHS.some((a) => p === a || p.startsWith(`${a}/`));
}
