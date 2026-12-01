// dashboard/src/lib/youtube-tags.ts
//
// YouTube videos.insert rejects snippet.tags with reason invalidTags when
// the accounted length is over 500 characters. YouTube counts each tag,
// a comma between tags, and quotation marks it wraps around any tag that
// contains a space. See:
// https://developers.google.com/youtube/v3/docs/videos#snippet.tags[]
//
// Vayeishev (2026-12-01) was rejected because 38 operator-edited tags
// accounted for 620 characters. This helper cleans a tag list before
// upload (and on save) so that cannot happen again.

/** YouTube's hard cap on snippet.tags, including commas and added quotes. */
export const YOUTUBE_TAGS_HARD_LIMIT = 500;

/**
 * Soft cap used when sanitizing. Leaves a little headroom under the
 * official 500 so a later quote or comma cannot tip the list over.
 */
export const YOUTUBE_TAGS_SAFE_LIMIT = 450;

/** Individual tags longer than this are dropped. YouTube has no published
 *  per-tag maximum, but 100 is well above any useful keyword. */
export const YOUTUBE_TAG_MAX_LENGTH = 100;

/** Historic default used when the operator has not set tags. */
export const DEFAULT_YOUTUBE_TAGS = ['Torah', 'Tai Chi', 'Shorts'];

/** Character cost of one tag as YouTube counts it (quotes around multi-word). */
export function youtubeTagAccountedLength(tag: string): number {
  const quotes = /\s/.test(tag) ? 2 : 0;
  return tag.length + quotes;
}

/** Character cost of a tag list, including commas between tags. */
export function youtubeTagsAccountedLength(tags: readonly string[]): number {
  if (tags.length === 0) return 0;
  const body = tags.reduce((sum, tag) => sum + youtubeTagAccountedLength(tag), 0);
  return body + (tags.length - 1);
}

function cleanOneTag(raw: string): string | null {
  let tag = String(raw);
  // Collapse newlines / tabs so a pasted block cannot sneak in.
  tag = tag.replace(/[\r\n\t]+/g, ' ');
  // Strip hashtags, angle brackets (explicitly illegal), and quotes
  // (YouTube adds its own around multi-word tags).
  tag = tag.replace(/[#<>"]/g, '');
  // Drop ASCII control characters and zero-width / BOM.
  tag = tag.replace(/[\u0000-\u001F\u007F\u200B-\u200D\uFEFF]/g, '');
  tag = tag.replace(/\s+/g, ' ').trim();
  if (!tag) return null;
  if (tag.length > YOUTUBE_TAG_MAX_LENGTH) return null;
  return tag;
}

/**
 * Clean a tag list so it is safe to send as snippet.tags.
 * - trims whitespace, strips # < > " and control characters
 * - splits a value that still contains commas
 * - drops empty / whitespace-only tags and over-long tags
 * - dedupes case-insensitively, keeping the first spelling
 * - keeps operator order and drops tags from the end once the
 *   accounted length would exceed `maxTotal` (default 450)
 */
export function sanitizeYoutubeTags(
  tags: readonly string[] | null | undefined,
  maxTotal: number = YOUTUBE_TAGS_SAFE_LIMIT,
): string[] {
  if (!tags || tags.length === 0) return [];

  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const raw of tags) {
    const pieces = String(raw).split(',');
    for (const piece of pieces) {
      const tag = cleanOneTag(piece);
      if (!tag) continue;
      const key = tag.toLowerCase();
      if (seen.has(key)) continue;
      const next = [...cleaned, tag];
      if (youtubeTagsAccountedLength(next) > maxTotal) continue;
      seen.add(key);
      cleaned.push(tag);
    }
  }
  return cleaned;
}
