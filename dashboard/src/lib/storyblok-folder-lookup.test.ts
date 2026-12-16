// Run: node --test --experimental-strip-types src/lib/storyblok-folder-lookup.test.ts  (from dashboard/)
//
// Regression for Dec 16, 2026: creating a new article failed with
// "Storyblok folder not found: articles". Storyblok ignores is_folder on the
// Management API stories list, so the lookup also returned the folder's
// children; once there were 25+ newer articles the folder fell onto page 2.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.STORYBLOK_SPACE_ID = '123';
process.env.STORYBLOK_MANAGEMENT_TOKEN = 'test-token';
process.env.STORYBLOK_PREVIEW_TOKEN = 'test-preview';

const FOLDER_ID = 167865733238311;

// Simulates Storyblok: is_folder is ignored, folder_only is honoured,
// results are newest-first, and the (old) folder sorts after its children.
function makeStoryblok(children: number, folderSlug: string) {
  const calls: string[] = [];
  const posts: Record<string, unknown>[] = [];
  const all = [
    ...Array.from({ length: children }, (_, i) => ({
      id: 900000 + i,
      slug: folderSlug + '-child-' + i,
      is_folder: false,
      parent_id: FOLDER_ID,
    })),
    { id: FOLDER_ID, slug: folderSlug, is_folder: true, parent_id: 0 },
  ];
  const fetchMock = async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(url.pathname + url.search);
    if ((init?.method ?? 'GET') === 'POST') {
      posts.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ story: { id: 1, slug: 'new-article' } }), { status: 201 });
    }
    let list = all;
    if (url.searchParams.get('folder_only') === '1') list = all.filter((s) => s.is_folder);
    const starts = url.searchParams.get('starts_with');
    if (starts) list = list.filter((s) => s.slug.startsWith(starts));
    const per = Number(url.searchParams.get('per_page') ?? 25);
    const page = Number(url.searchParams.get('page') ?? 1);
    const slice = list.slice((page - 1) * per, page * per);
    return new Response(JSON.stringify({ stories: slice }), {
      status: 200,
      headers: { total: String(list.length) },
    });
  };
  return { calls, posts, fetchMock };
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

async function loadFresh() {
  // Fresh module each time so the folder-id cache doesn't leak between tests.
  return import('./storyblok.ts?t=' + Math.random());
}

const article = {
  title: 'New article',
  slug: 'new-article',
  published: false,
};

test('creates a new article when the articles folder has 26 children (folder was on page 2)', async () => {
  const sb = makeStoryblok(26, 'articles');
  globalThis.fetch = sb.fetchMock as typeof fetch;
  const mod = await loadFresh();
  const story = await mod.createArticle(article);
  assert.equal(story.slug, 'new-article');
  assert.equal(sb.posts.length, 1);
  assert.equal((sb.posts[0].story as { parent_id: number }).parent_id, FOLDER_ID);
});

test('old behaviour reproduced: is_folder=1 with per_page=25 does not return the folder', async () => {
  const sb = makeStoryblok(26, 'articles');
  const res = await sb.fetchMock(
    'https://mapi.storyblok.com/v1/spaces/123/stories/?starts_with=articles&is_folder=1&per_page=25',
  );
  const data = await res.json();
  assert.equal(data.stories.length, 25);
  assert.ok(!data.stories.some((s: { slug: string }) => s.slug === 'articles'));
});

test('still throws when the folder really does not exist', async () => {
  const sb = makeStoryblok(3, 'other');
  globalThis.fetch = sb.fetchMock as typeof fetch;
  const mod = await loadFresh();
  await assert.rejects(() => mod.createArticle(article), /Storyblok folder not found: articles/);
  assert.equal(sb.posts.length, 0);
});

test('finds the folder on a later page if folder_only is ever ignored too', async () => {
  const sb = makeStoryblok(150, 'articles');
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    url.searchParams.delete('folder_only'); // pretend folder_only stopped working
    return sb.fetchMock(url.toString(), init);
  }) as typeof fetch;
  const mod = await loadFresh();
  await mod.createArticle(article);
  const gets = sb.calls.filter((c) => !c.includes('POST'));
  assert.ok(sb.posts.length === 1);
  assert.equal((sb.posts[0].story as { parent_id: number }).parent_id, FOLDER_ID);
  assert.ok(gets.length >= 2, 'should have paged past page 1');
});

