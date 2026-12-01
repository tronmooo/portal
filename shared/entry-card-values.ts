// What a chat card says was logged is what was STORED (L2 for tracker
// entries). The card used to print the model's tool input: "Log Walk the Dog"
// stored { activityType, count: 1, duration: 30, caloriesBurned: 130 } while
// the card read "walk · 1 count", and its Edit form opened on the input — so
// the duration and calories the server estimated were nowhere to edit
// (owner, 2026-12-01).

/** The values a chat card shows and edits for a saved tracker entry: the
 *  stored row's values, plus the engine's estimate provenance so estimated
 *  figures still read "≈ … (est.)". Null when `row` is not a saved entry. */
export function entryCardValues(row: any): Record<string, any> | null {
  if (!row || typeof row !== "object" || row.error) return null;
  const values = row.values;
  if (!values || typeof values !== "object" || Array.isArray(values)) return null;
  if (typeof row.id !== "string" || !row.id) return null;
  const enrichment = row.computed?.enrichment ?? values._enrichment;
  return { ...values, ...(enrichment && typeof enrichment === "object" ? { _enrichment: enrichment } : {}) };
}

/** Keys an entry editor shows and may change: never reserved metadata
 *  (`_notes`, `_enrichment`, any `_` key) — echoing those back as "values"
 *  wrote them into the entry. */
export function editableEntryKeys(values: Record<string, any> | null | undefined): string[] {
  return Object.keys(values || {}).filter((k) => !k.startsWith("_"));
}

/** Does this edit still hold a value? An entry with none is refused by the
 *  server (tracker-entry-guard); the editor says so before sending it. */
export function entryEditHasValue(values: Record<string, any> | null | undefined): boolean {
  return editableEntryKeys(values).some((k) => {
    const v = (values as any)[k];
    return v !== null && v !== undefined && String(v).trim() !== "" && !(typeof v === "number" && isNaN(v));
  });
}
