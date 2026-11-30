// website/src/lib/more-teachings.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MORE_TEACHINGS_COUNT,
  isPublishedTeaching,
  pickMoreTeachings,
  type MoreTeachingsItem,
} from "./more-teachings.ts";

function item(
  slug: string,
  order: number,
  extra: Partial<MoreTeachingsItem> = {},
): MoreTeachingsItem {
  return {
    slug,
    name: slug[0].toUpperCase() + slug.slice(1),
    order,
    ...extra,
  };
}

function published(
  slug: string,
  order: number,
  at: string,
  extra: Partial<MoreTeachingsItem> = {},
): MoreTeachingsItem {
  return item(slug, order, {
    videoUrl: `https://cdn.test/${slug}.mp4`,
    thumbUrl: `https://cdn.test/${slug}.png`,
    videoPublishedAt: at,
    ...extra,
  });
}

test("isPublishedTeaching: needs video, thumb, and a publish timestamp", () => {
  assert.equal(isPublishedTeaching(published("vayishlach", 8, "2026-11-01")), true);
  assert.equal(isPublishedTeaching(item("vayeitzei", 7)), false);
  assert.equal(
    isPublishedTeaching(
      item("vayeshev", 9, {
        videoUrl: "https://cdn.test/vayeshev.mp4",
        videoPublishedAt: "2026-11-20",
      }),
    ),
    false,
  );
  assert.equal(
    isPublishedTeaching(
      item("toldot", 6, {
        thumbUrl: "https://cdn.test/toldot.png",
        videoPublishedAt: "2026-10-20",
      }),
    ),
    false,
  );
});

test("pickMoreTeachings: empty or unknown current slug -> no cards (hide the section)", () => {
  const all = [published("vayishlach", 8, "2026-11-20")];
  assert.deepEqual(pickMoreTeachings([], "vayishlach"), []);
  assert.deepEqual(pickMoreTeachings(all, undefined), []);
  assert.deepEqual(pickMoreTeachings(all, null), []);
  assert.deepEqual(pickMoreTeachings(all, "does-not-exist"), []);
});

test("pickMoreTeachings: no other published videos -> empty (hide the section)", () => {
  const all = [
    item("vayeitzei", 7),
    published("vayishlach", 8, "2026-11-20"),
    item("vayeshev", 9),
  ];
  assert.deepEqual(pickMoreTeachings(all, "vayishlach"), []);
});

test("pickMoreTeachings: skips unpublished Torah-order neighbours (no coming soon)", () => {
  // The old page always showed Vayeitzei + Vayeshev next to Vayishlach,
  // even with no video — those empty cards are the bug.
  const toldot = published("toldot", 6, "2026-10-20");
  const noach = published("noach", 2, "2026-09-01");
  const all = [
    noach,
    toldot,
    item("vayeitzei", 7),
    published("vayishlach", 8, "2026-11-20"),
    item("vayeshev", 9),
  ];
  assert.deepEqual(
    pickMoreTeachings(all, "vayishlach").map((p) => p.slug),
    ["toldot", "noach"],
  );
});

test("pickMoreTeachings: prefers nearest published prev, then immediate next if published", () => {
  const toldot = published("toldot", 6, "2026-10-20");
  const vayeitzei = published("vayeitzei", 7, "2026-11-10");
  const vayeshev = published("vayeshev", 9, "2026-11-25");
  const all = [
    toldot,
    vayeitzei,
    published("vayishlach", 8, "2026-11-20"),
    vayeshev,
  ];
  assert.deepEqual(
    pickMoreTeachings(all, "vayishlach").map((p) => p.slug),
    ["vayeitzei", "vayeshev"],
  );
});

test("pickMoreTeachings: does not jump over an unpublished next week to a later parsha", () => {
  // Vayeitzei is the nearest previous published; Vayeshev has no video;
  // Emor is published later in the cycle. The second card should be the
  // most recently published other (Toldot), not a leap to Emor.
  const toldot = published("toldot", 6, "2026-10-20");
  const vayeitzei = published("vayeitzei", 7, "2026-11-10");
  const emor = published("emor", 31, "2026-05-01");
  const all = [
    toldot,
    vayeitzei,
    published("vayishlach", 8, "2026-11-20"),
    item("vayeshev", 9),
    emor,
  ];
  assert.deepEqual(
    pickMoreTeachings(all, "vayishlach").map((p) => p.slug),
    ["vayeitzei", "toldot"],
  );
});

test("pickMoreTeachings: fills leftover slots with the most recently published others", () => {
  // Only a previous neighbour is published; the second card should be
  // the newest remaining video, not the next-nearest unpublished parsha.
  const toldot = published("toldot", 6, "2026-10-20");
  const shavuot = published("shavuot", 200, "2026-11-10");
  const noach = published("noach", 2, "2026-09-01");
  const all = [
    noach,
    toldot,
    item("vayeitzei", 7),
    published("vayishlach", 8, "2026-11-20"),
    item("vayeshev", 9),
    shavuot,
  ];
  assert.deepEqual(
    pickMoreTeachings(all, "vayishlach").map((p) => p.slug),
    ["toldot", "shavuot"],
  );
});

test("pickMoreTeachings: never includes the current page", () => {
  const all = [
    published("toldot", 6, "2026-10-20"),
    published("vayishlach", 8, "2026-11-20"),
    published("shavuot", 200, "2026-11-10"),
  ];
  const slugs = pickMoreTeachings(all, "vayishlach").map((p) => p.slug);
  assert.equal(slugs.includes("vayishlach"), false);
  assert.equal(slugs.length, 2);
});

test("pickMoreTeachings: skips an absorbed double-parsha partner", () => {
  // Matot has the combined video; Masei is absorbed and must not appear
  // as the "next" teaching (Devarim should, if it has a video).
  const chukat = published("chukat", 39, "2026-06-01");
  const matot = published("matot", 42, "2026-07-01");
  const masei = item("masei", 43); // no own video → absorbed
  const devarim = published("devarim", 44, "2026-07-15");
  const all = [chukat, matot, masei, devarim];
  assert.deepEqual(
    pickMoreTeachings(all, "matot").map((p) => p.slug),
    ["chukat", "devarim"],
  );
});

test("pickMoreTeachings: a partner with its own video is not absorbed (leap year)", () => {
  const matot = published("matot", 42, "2026-07-01");
  const masei = published("masei", 43, "2026-07-08");
  const devarim = published("devarim", 44, "2026-07-15");
  const all = [matot, masei, devarim];
  assert.deepEqual(
    pickMoreTeachings(all, "matot").map((p) => p.slug),
    ["masei", "devarim"],
  );
});

test("pickMoreTeachings: does not wrap the year (last parsha is not previous of the first)", () => {
  // If we wrapped, Bereishit's previous neighbour would be Vezot and it
  // would come first. Without wrapping, Toldot is the nearest next and
  // Vezot only appears as a recency fill, in second place.
  const toldot = published("toldot", 6, "2026-11-01");
  const vezot = published("vezot-haberakhah", 54, "2026-09-20");
  const all = [published("bereishit", 1, "2026-10-01"), toldot, vezot];
  assert.deepEqual(
    pickMoreTeachings(all, "bereishit").map((p) => p.slug),
    ["toldot", "vezot-haberakhah"],
  );
});

test("pickMoreTeachings: never returns more than the limit (default 2)", () => {
  const all = [
    published("a", 1, "2026-01-01"),
    published("b", 2, "2026-02-01"),
    published("c", 3, "2026-03-01"),
    published("d", 4, "2026-04-01"),
  ];
  assert.equal(MORE_TEACHINGS_COUNT, 2);
  assert.equal(pickMoreTeachings(all, "b").length, 2);
  assert.equal(pickMoreTeachings(all, "b", 1).length, 1);
  assert.deepEqual(pickMoreTeachings(all, "b", 0), []);
});
