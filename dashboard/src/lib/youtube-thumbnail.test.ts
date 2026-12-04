import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  THUMBNAIL_PROCESSING_BUDGET_MS,
  backoffDelayMs,
  setThumbnailWhenProcessed,
} from './youtube-thumbnail.ts';

// A scripted fake of the three endpoints we touch. No network, no real token.
function fakeYouTube(opts: {
  processing: Array<string | { status: number; body: string }>;
  setStatus?: number;
  setBody?: string;
  imageStatus?: number;
}) {
  const calls: Array<{ url: string; method: string }> = [];
  let listCalls = 0;
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method });
    if (url.startsWith('https://img.test/')) {
      return new Response(new Uint8Array([1, 2, 3]), {
        status: opts.imageStatus ?? 200,
        headers: { 'content-type': 'image/jpeg' },
      });
    }
    if (url.startsWith('https://www.googleapis.com/youtube/v3/videos')) {
      const step = opts.processing[Math.min(listCalls++, opts.processing.length - 1)];
      if (typeof step !== 'string') return new Response(step.body, { status: step.status });
      return Response.json({
        items: step === 'missing' ? [] : [{ processingDetails: { processingStatus: step } }],
      });
    }
    if (url.startsWith('https://www.googleapis.com/upload/youtube/v3/thumbnails/set')) {
      return new Response(opts.setBody ?? '{}', { status: opts.setStatus ?? 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  return { f, calls, listCalls: () => listCalls };
}

function fakeClock() {
  let t = 0;
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => t,
    sleep: async (ms: number) => { sleeps.push(ms); t += ms; },
  };
}

const base = { videoId: 'abc123', accessToken: 'test-token', thumbnailUrl: 'https://img.test/c.jpg' };

test('backoff grows 2s..8s and stays capped', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 9].map(backoffDelayMs), [2000, 3000, 4000, 5000, 6000, 7000, 8000, 8000]);
});

test('already processed: sets the thumbnail straight away without sleeping', async () => {
  const yt = fakeYouTube({ processing: ['succeeded'] });
  const clock = fakeClock();
  const out = await setThumbnailWhenProcessed({ ...base, deps: { fetch: yt.f, ...clock } });
  assert.deepEqual(out, { status: 'applied' });
  assert.deepEqual(clock.sleeps, []);
  const set = yt.calls.filter((c) => c.method === 'POST');
  assert.equal(set.length, 1);
  assert.match(set[0].url, /thumbnails\/set\?videoId=abc123&uploadType=media/);
});

test('waits through processing, then sets exactly once after succeeded', async () => {
  const yt = fakeYouTube({ processing: ['processing', 'processing', 'succeeded'] });
  const clock = fakeClock();
  const out = await setThumbnailWhenProcessed({ ...base, deps: { fetch: yt.f, ...clock } });
  assert.deepEqual(out, { status: 'applied' });
  assert.deepEqual(clock.sleeps, [2000, 3000]);
  assert.equal(yt.listCalls(), 3);
  const order = yt.calls.map((c) => (c.url.includes('thumbnails/set') ? 'set' : c.url.includes('/videos?') ? 'list' : 'img'));
  assert.deepEqual(order, ['img', 'list', 'list', 'list', 'set']);
});

test('a video that is not visible yet counts as still processing', async () => {
  const yt = fakeYouTube({ processing: ['missing', 'succeeded'] });
  const clock = fakeClock();
  const out = await setThumbnailWhenProcessed({ ...base, deps: { fetch: yt.f, ...clock } });
  assert.equal(out.status, 'applied');
});

test('never succeeds in time: pending, nothing sent, within the budget', async () => {
  const yt = fakeYouTube({ processing: ['processing'] });
  const clock = fakeClock();
  const out = await setThumbnailWhenProcessed({ ...base, deps: { fetch: yt.f, ...clock } });
  assert.equal(out.status, 'pending');
  if (out.status !== 'pending') return;
  assert.match(out.error, /still processing/);
  assert.match(out.error, /Change the YouTube thumbnail/);
  assert.ok(out.waitedMs <= THUMBNAIL_PROCESSING_BUDGET_MS);
  assert.ok(clock.sleeps.reduce((a, b) => a + b, 0) <= THUMBNAIL_PROCESSING_BUDGET_MS);
  assert.equal(yt.calls.filter((c) => c.method === 'POST').length, 0);
});

test('custom budget is respected', async () => {
  const yt = fakeYouTube({ processing: ['processing'] });
  const clock = fakeClock();
  const out = await setThumbnailWhenProcessed({ ...base, budgetMs: 5000, deps: { fetch: yt.f, ...clock } });
  assert.equal(out.status, 'pending');
  assert.ok(clock.sleeps.reduce((a, b) => a + b, 0) <= 5000);
});

test('processing failed/terminated is a failure, not a wait', async () => {
  for (const s of ['failed', 'terminated']) {
    const yt = fakeYouTube({ processing: [s] });
    const clock = fakeClock();
    const out = await setThumbnailWhenProcessed({ ...base, deps: { fetch: yt.f, ...clock } });
    assert.equal(out.status, 'failed');
    assert.deepEqual(clock.sleeps, []);
    assert.equal(yt.calls.filter((c) => c.method === 'POST').length, 0);
  }
});

test('videos.list error fails fast with the status', async () => {
  const yt = fakeYouTube({ processing: [{ status: 403, body: 'forbidden' }] });
  const out = await setThumbnailWhenProcessed({ ...base, deps: { fetch: yt.f, ...fakeClock() } });
  assert.equal(out.status, 'failed');
  if (out.status === 'failed') assert.match(out.error, /videos\.list 403/);
});

test('thumbnails.set 403 (eligibility) is reported with the YouTube message', async () => {
  const yt = fakeYouTube({
    processing: ['succeeded'],
    setStatus: 403,
    setBody: "The authenticated user doesn't have permissions to upload and set custom video thumbnails.",
  });
  const out = await setThumbnailWhenProcessed({ ...base, deps: { fetch: yt.f, ...fakeClock() } });
  assert.equal(out.status, 'failed');
  if (out.status === 'failed') assert.match(out.error, /thumbnails\.set 403: The authenticated user/);
});

test('image download failure fails before polling YouTube', async () => {
  const yt = fakeYouTube({ processing: ['succeeded'], imageStatus: 404 });
  const out = await setThumbnailWhenProcessed({ ...base, deps: { fetch: yt.f, ...fakeClock() } });
  assert.deepEqual(out, { status: 'failed', error: 'could not download thumbnail (404)' });
  assert.equal(yt.listCalls(), 0);
});

test('a throwing fetch becomes a failed outcome, never an exception', async () => {
  const f = (async () => { throw new Error('socket hang up'); }) as typeof fetch;
  const out = await setThumbnailWhenProcessed({ ...base, deps: { fetch: f, ...fakeClock() } });
  assert.equal(out.status, 'failed');
  if (out.status === 'failed') assert.match(out.error, /socket hang up/);
});
