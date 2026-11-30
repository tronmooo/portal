// The finished MP4 travels to the artifact as base64 text rows: its page has
// no network, and the Supabase connector answers text. 256 KiB of base64 per
// row keeps every connector answer well under its size limits.
export const CHUNK_CHARS = 256 * 1024;

export function splitChunks(b64: string, size = CHUNK_CHARS): string[] {
  if (size <= 0 || size % 4 !== 0) throw new Error("chunk size must be a positive multiple of 4");
  const out: string[] = [];
  for (let i = 0; i < b64.length; i += size) out.push(b64.slice(i, i + size));
  return out;
}
