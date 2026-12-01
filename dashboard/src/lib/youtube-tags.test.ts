import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_YOUTUBE_TAGS,
  YOUTUBE_TAGS_HARD_LIMIT,
  YOUTUBE_TAGS_SAFE_LIMIT,
  sanitizeYoutubeTags,
  youtubeTagAccountedLength,
  youtubeTagsAccountedLength,
} from './youtube-tags.ts';

// The 38 tags stored on Vayeishev's canonical clip_plan and sent to
// YouTube on 2026-12-01, which videos.insert rejected as invalidTags.
const VAYEISHEV_TAGS = [
  'Vayeishev',
  'Vayeshev',
  'Vayeishev Torah portion',
  'Vayeshev Torah portion',
  'Torah portion this week',
  "this week's Torah portion",
  'Parashat Vayeishev',
  'Parashat Vayeshev',
  'Parshat Vayeishev',
  'Parshat Vayeshev',
  'Parsha Vayeishev',
  'Parsha Vayeshev',
  'Vayeishev Parsha',
  'Vayeshev Parsha',
  'Vayeishev Torah',
  'Vayeshev Torah',
  'Vayeishev 2026',
  'Vayeshev 2026',
  'Joseph',
  'Yosef',
  'Joseph and his brothers',
  "Joseph's coat",
  'coat of many colors',
  'jealousy',
  'envy',
  'resentment',
  'sibling rivalry',
  'controlling emotions',
  'pause before reacting',
  'Tai Chi',
  'Taiji',
  'internal martial arts',
  'Torah',
  'Torah wisdom',
  'Jewish wisdom',
  'Judaism',
  'Torah Tai Chi',
  'Israel',
];

test('multi-word tags add two quote characters to the accounted length', () => {
  assert.equal(youtubeTagAccountedLength('Torah'), 5);
  assert.equal(youtubeTagAccountedLength('Tai Chi'), 7 + 2);
});

test('list length counts commas between tags plus quotes on multi-word tags', () => {
  // "Torah","Tai Chi",Shorts → 5 + 1 + (7+2) + 1 + 6 = 22
  assert.equal(youtubeTagsAccountedLength(DEFAULT_YOUTUBE_TAGS), 22);
  assert.equal(youtubeTagsAccountedLength([]), 0);
});

test('Vayeishev 38-tag list exceeds YouTube’s 500-character hard limit', () => {
  const accounted = youtubeTagsAccountedLength(VAYEISHEV_TAGS);
  assert.equal(accounted, 620);
  assert.ok(accounted > YOUTUBE_TAGS_HARD_LIMIT);
});

test('sanitize keeps Vayeishev under the safe limit and preserves earlier tags', () => {
  const cleaned = sanitizeYoutubeTags(VAYEISHEV_TAGS);
  const accounted = youtubeTagsAccountedLength(cleaned);
  assert.ok(accounted <= YOUTUBE_TAGS_SAFE_LIMIT, `accounted ${accounted}`);
  assert.ok(accounted > 0);
  assert.equal(cleaned[0], 'Vayeishev');
  assert.equal(cleaned[1], 'Vayeshev');
  assert.ok(cleaned.includes('Joseph'));
  // Later tags fall off once the budget is spent; brand tags were last.
  assert.ok(!cleaned.includes('Israel'));
  assert.ok(!cleaned.includes('Torah Tai Chi'));
});

test('strips hashtags, angle brackets, quotes, and surrounding whitespace', () => {
  assert.deepEqual(
    sanitizeYoutubeTags(['  #Torah  ', '<Tai Chi>', 'Shorts"']),
    ['Torah', 'Tai Chi', 'Shorts'],
  );
});

test('drops empty, whitespace-only, and newline-only tags', () => {
  assert.deepEqual(
    sanitizeYoutubeTags(['Torah', '', '   ', '\n', 'Tai Chi']),
    ['Torah', 'Tai Chi'],
  );
});

test('splits a value that still contains commas and collapses internal whitespace', () => {
  assert.deepEqual(
    sanitizeYoutubeTags(['Torah,  Tai   Chi , Shorts']),
    ['Torah', 'Tai Chi', 'Shorts'],
  );
});

test('dedupes case-insensitively and keeps the first spelling', () => {
  assert.deepEqual(
    sanitizeYoutubeTags(['Torah', 'torah', 'TORAH', 'Tai Chi']),
    ['Torah', 'Tai Chi'],
  );
});

test('drops a tag longer than 100 characters', () => {
  const long = 'a'.repeat(101);
  assert.deepEqual(sanitizeYoutubeTags(['Torah', long, 'Shorts']), ['Torah', 'Shorts']);
});

test('null, undefined, and empty input become an empty list', () => {
  assert.deepEqual(sanitizeYoutubeTags(null), []);
  assert.deepEqual(sanitizeYoutubeTags(undefined), []);
  assert.deepEqual(sanitizeYoutubeTags([]), []);
});

test('historic default tags are left unchanged and well under the limit', () => {
  const cleaned = sanitizeYoutubeTags(DEFAULT_YOUTUBE_TAGS);
  assert.deepEqual(cleaned, DEFAULT_YOUTUBE_TAGS);
  assert.ok(youtubeTagsAccountedLength(cleaned) < YOUTUBE_TAGS_SAFE_LIMIT);
});

test('respects a custom maxTotal', () => {
  // "Torah" is 5; adding "Tai Chi" would be 5+1+9=15.
  assert.deepEqual(sanitizeYoutubeTags(['Torah', 'Tai Chi', 'Shorts'], 10), ['Torah']);
});
