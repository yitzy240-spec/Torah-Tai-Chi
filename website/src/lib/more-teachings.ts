// website/src/lib/more-teachings.ts
//
// "More teachings" on a video detail page. Only other parshiot/holidays that
// already have a published video — never a "coming soon" placeholder.
// Matches the homepage carousel and /videos filter (Yonah 2026-06-02:
// coming-soon cards were noise) and avoids implying next week's parsha is
// already lined up when it has no video yet.
//
// Kept free of Supabase / env imports so it unit-tests under plain node.

import { isAbsorbedPartner } from "./parsha-display.ts";

/** How many cards the section renders today (prev + next). The CSS grid
 *  is three columns on desktop, but the page has always shown two. */
export const MORE_TEACHINGS_COUNT = 2;

export interface MoreTeachingsItem {
  slug: string;
  name: string;
  order: number;
  hebrewName?: string;
  videoUrl?: string | null;
  thumbUrl?: string | null;
  videoPublishedAt?: string | null;
}

/** A teaching is shown only when it has a real video, a thumb, and a
 *  publish timestamp — the same bar the homepage carousel uses. */
export function isPublishedTeaching<T extends MoreTeachingsItem>(p: T): boolean {
  return Boolean(p.videoUrl && p.thumbUrl && p.videoPublishedAt);
}

/**
 * Pick the cards for the "More teachings" row on `/videos/[slug]`.
 *
 * Returns at most `limit` other published teachings, preferring the
 * nearest published teaching earlier in Torah order, then the immediate
 * next neighbour if that neighbour already has a video. Don't jump over
 * an unpublished "next week" to a distant later parsha; leftover slots
 * are filled with the most recently published others. Absorbed
 * double-parsha partners and the current page are excluded. An empty
 * list means the section should be hidden.
 */
export function pickMoreTeachings<T extends MoreTeachingsItem>(
  all: readonly T[],
  currentSlug: string | undefined | null,
  limit: number = MORE_TEACHINGS_COUNT,
): T[] {
  if (!currentSlug || limit <= 0) return [];

  const ordered = [...all].sort((a, b) => a.order - b.order);
  const idx = ordered.findIndex((p) => p.slug === currentSlug);
  if (idx < 0) return [];

  const eligible = (p: T): boolean =>
    p.slug !== currentSlug &&
    isPublishedTeaching(p) &&
    !isAbsorbedPartner(p, [...all]);

  const picked: T[] = [];
  const seen = new Set<string>();
  const take = (p: T | undefined) => {
    if (!p || seen.has(p.slug) || picked.length >= limit) return;
    picked.push(p);
    seen.add(p.slug);
  };

  // Nearest published teaching earlier in Torah order.
  for (let i = idx - 1; i >= 0; i--) {
    if (eligible(ordered[i])) {
      take(ordered[i]);
      break;
    }
  }

  // The next non-absorbed neighbour, but only if it already has a video.
  for (let i = idx + 1; i < ordered.length; i++) {
    if (isAbsorbedPartner(ordered[i], [...all])) continue;
    if (eligible(ordered[i])) take(ordered[i]);
    break;
  }

  // Fill remaining slots with the most recently published other videos.
  const byRecency = ordered
    .filter((p) => eligible(p) && !seen.has(p.slug))
    .sort((a, b) =>
      (b.videoPublishedAt ?? "").localeCompare(a.videoPublishedAt ?? ""),
    );
  for (const p of byRecency) take(p);

  return picked;
}
