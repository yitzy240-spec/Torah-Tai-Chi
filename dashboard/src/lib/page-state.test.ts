// dashboard/src/lib/page-state.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectPageState, hasScriptRows, showDraftViewFor, editablePhase4Target } from './page-state.ts';

const base = { jobs: [], videos: [], posts: [], clipsByJobId: {}, hasScripts: false };

test('empty: no jobs, no videos -> empty', () => {
  const s = selectPageState(base);
  assert.deepEqual(s, { kind: 'empty' });
});

test('draft-in-progress: in-flight job, no live video -> draft', () => {
  const s = selectPageState({
    ...base,
    jobs: [
      {
        id: 'j1',
        status: 'generating_clips',
        kind: 'parsha',
        videoId: null,
        clipPlanId: 'cp1',
        completedAt: null,
        triggeredAt: '2026-05-17T00:00:00Z',
      },
    ],
    clipsByJobId: { j1: [{ storagePath: '/clips/0.mp4' }] },
  });
  assert.equal(s.kind, 'draft-in-progress');
  // Phase 3 was retired 2026-06-01 — clips with renders but no
  // stitched video now resolve to Phase 2 (the full editor).
  if (s.kind === 'draft-in-progress') assert.equal(s.phase, 2);
});

test('live-at-rest: published video, no draft -> live-at-rest', () => {
  const s = selectPageState({
    ...base,
    jobs: [
      {
        id: 'j1',
        status: 'done',
        kind: 'parsha',
        videoId: 'v1',
        clipPlanId: 'cp1',
        completedAt: '2026-05-17T01:00:00Z',
        triggeredAt: '2026-05-17T00:00:00Z',
      },
    ],
    videos: [{ id: 'v1', jobId: 'j1', publishedToWebsite: true }],
  });
  assert.deepEqual(s, { kind: 'live-at-rest', liveVideoId: 'v1' });
});

test('live-and-draft: published video AND a new in-flight job -> live-and-draft', () => {
  const s = selectPageState({
    ...base,
    jobs: [
      {
        id: 'j1',
        status: 'done',
        kind: 'parsha',
        videoId: 'v1',
        clipPlanId: 'cp1',
        completedAt: '2026-05-17T01:00:00Z',
        triggeredAt: '2026-05-17T00:00:00Z',
      },
      {
        id: 'j2',
        status: 'generating_plan',
        kind: 'parsha',
        videoId: null,
        clipPlanId: null,
        completedAt: null,
        triggeredAt: '2026-05-17T02:00:00Z',
      },
    ],
    videos: [{ id: 'v1', jobId: 'j1', publishedToWebsite: true }],
  });
  assert.equal(s.kind, 'live-and-draft');
});

test('phase 4 when draft has a stitched video but no live row yet', () => {
  const s = selectPageState({
    ...base,
    jobs: [
      {
        id: 'j1',
        status: 'done',
        kind: 'parsha',
        videoId: 'v1',
        clipPlanId: 'cp1',
        completedAt: '2026-05-17T01:00:00Z',
        triggeredAt: '2026-05-17T00:00:00Z',
      },
    ],
    videos: [{ id: 'v1', jobId: 'j1', publishedToWebsite: false }],
    // No posts -> not "live". Should be draft-in-progress phase 4.
  });
  assert.equal(s.kind, 'draft-in-progress');
  if (s.kind === 'draft-in-progress') assert.equal(s.phase, 4);
});

test('plan-only done counts as a draft awaiting clip rendering (phase 2)', () => {
  const s = selectPageState({
    ...base,
    jobs: [
      {
        id: 'jp',
        status: 'done',
        kind: 'plan-only',
        videoId: null,
        clipPlanId: 'cp1',
        completedAt: '2026-05-17T00:30:00Z',
        triggeredAt: '2026-05-17T00:00:00Z',
      },
    ],
  });
  assert.equal(s.kind, 'draft-in-progress');
  if (s.kind === 'draft-in-progress') assert.equal(s.phase, 2);
});

test('script-only: hasScripts true, no jobs/videos -> phase 1 draft with null jobId', () => {
  const s = selectPageState({ ...base, hasScripts: true });
  assert.equal(s.kind, 'draft-in-progress');
  if (s.kind === 'draft-in-progress') {
    assert.equal(s.phase, 1);
    assert.equal(s.draftJobId, null);
  }
});

test('script-only WITH a live video -> live-and-draft phase 1 with null jobId', () => {
  const s = selectPageState({
    ...base,
    hasScripts: true,
    jobs: [
      {
        id: 'j1',
        status: 'done',
        kind: 'parsha',
        videoId: 'v1',
        clipPlanId: 'cp1',
        completedAt: '2026-05-17T01:00:00Z',
        triggeredAt: '2026-05-17T00:00:00Z',
      },
    ],
    videos: [{ id: 'v1', jobId: 'j1', publishedToWebsite: true }],
  });
  assert.equal(s.kind, 'live-and-draft');
  if (s.kind === 'live-and-draft') {
    assert.equal(s.phase, 1);
    assert.equal(s.draftJobId, null);
  }
});

// ── hasScriptRows ──────────────────────────────────────────────────────────
//
// Regression guard for the "Start scripting does nothing" dead end
// (Yonah, Ki Teitzei, 2026-08-16). startFromEmpty writes a placeholder row
// with draft_text ''. shell-data used to require non-empty draft_text here,
// so the row never flipped the page out of 'empty' and the button appeared
// inert. A placeholder MUST count as a script.

test('hasScriptRows: no rows -> false', () => {
  assert.equal(hasScriptRows([]), false);
});

test('hasScriptRows: placeholder row with empty draft_text -> true', () => {
  assert.equal(hasScriptRows([{ id: 's1', option: 'A-tight', draft_text: '' }]), true);
});

test('hasScriptRows: written script -> true', () => {
  assert.equal(hasScriptRows([{ id: 's1', option: 'A-tight', draft_text: 'Shalom.' }]), true);
});

test('placeholder script alone opens Phase 1 rather than the empty state', () => {
  const s = selectPageState({
    ...base,
    hasScripts: hasScriptRows([{ id: 's1', option: 'A-tight', draft_text: '' }]),
  });
  assert.equal(s.kind, 'draft-in-progress');
  if (s.kind === 'draft-in-progress') {
    assert.equal(s.phase, 1);
    assert.equal(s.draftJobId, null);
  }
});

// ── recency beats job class ────────────────────────────────────────────────
//
// Regression guard for Yonah's Bereishit report (2026-10-04): "I select write
// my own script but when he generates clip plan it comes from the AI variant
// instead." Bereishit carried an old test render — done, with a video, never
// published — which matched the done-unpublished class forever. Because the
// draft was chosen by class before recency, that render outranked his newly
// generated plan the instant the plan-only job left the in-flight statuses.

const OLD_STRANDED_RENDER = {
  id: 'j-old-test',
  status: 'done',
  kind: 'parsha',
  videoId: 'v-old',
  clipPlanId: 'cp-ai-variant',
  completedAt: '2026-04-01T10:00:00Z',
  triggeredAt: '2026-04-01T09:00:00Z',
};

test('a newly finished plan-only job outranks an old never-published render', () => {
  const s = selectPageState({
    ...base,
    hasScripts: true,
    jobs: [
      OLD_STRANDED_RENDER,
      {
        id: 'j-his-plan',
        status: 'done',
        kind: 'plan-only',
        videoId: null,
        clipPlanId: 'cp-his-script',
        completedAt: '2026-10-04T12:05:00Z',
        triggeredAt: '2026-10-04T12:00:00Z',
      },
    ],
    videos: [{ id: 'v-old', jobId: 'j-old-test', publishedToWebsite: false }],
  });
  assert.equal(s.kind, 'draft-in-progress');
  if (s.kind === 'draft-in-progress') {
    assert.equal(s.draftJobId, 'j-his-plan');
    assert.equal(s.phase, 2);
  }
});

test('that plan also wins while it is still generating', () => {
  const s = selectPageState({
    ...base,
    hasScripts: true,
    jobs: [
      OLD_STRANDED_RENDER,
      {
        id: 'j-his-plan',
        status: 'generating_plan',
        kind: 'plan-only',
        videoId: null,
        clipPlanId: null,
        completedAt: null,
        triggeredAt: '2026-10-04T12:00:00Z',
      },
    ],
    videos: [{ id: 'v-old', jobId: 'j-old-test', publishedToWebsite: false }],
  });
  assert.equal(s.kind, 'draft-in-progress');
  if (s.kind === 'draft-in-progress') assert.equal(s.draftJobId, 'j-his-plan');
});

test('the old render still wins when nothing newer exists', () => {
  const s = selectPageState({
    ...base,
    hasScripts: true,
    jobs: [OLD_STRANDED_RENDER],
    videos: [{ id: 'v-old', jobId: 'j-old-test', publishedToWebsite: false }],
  });
  assert.equal(s.kind, 'draft-in-progress');
  if (s.kind === 'draft-in-progress') {
    assert.equal(s.draftJobId, 'j-old-test');
    assert.equal(s.phase, 4);
  }
});

test('draft selection does not depend on the order jobs arrive in', () => {
  const jobs = [
    OLD_STRANDED_RENDER,
    {
      id: 'j-compose',
      status: 'done',
      kind: 'compose',
      videoId: 'v-new',
      clipPlanId: 'cp-his-script',
      completedAt: '2026-10-04T13:00:00Z',
      triggeredAt: '2026-10-04T12:50:00Z',
    },
  ];
  const videos = [
    { id: 'v-old', jobId: 'j-old-test', publishedToWebsite: false },
    { id: 'v-new', jobId: 'j-compose', publishedToWebsite: false },
  ];
  for (const ordered of [jobs, [...jobs].reverse()]) {
    const s = selectPageState({ ...base, hasScripts: true, jobs: ordered, videos });
    assert.equal(s.kind, 'draft-in-progress');
    if (s.kind === 'draft-in-progress') assert.equal(s.draftJobId, 'j-compose');
  }
});

// ── year over year ─────────────────────────────────────────────────────────
//
// A parsha gets one published video per year, so from the second cycle on
// there are several live videos and the newest has to win. liveVideo used to
// be `videos.find(...)` over an array shell-data fetches with no ORDER BY —
// row order, i.e. a coin flip. Landing on last year's video made this year's
// freshly published one a phantom draft: it isn't the single liveVideo, so
// its compose job matched the done-unpublished class and the page presented
// the live video as unfinished work at Phase 4, with last year's video on
// the live strip. Yitzy, 2026-10-04: "this highlights a general problem with
// year over year creation."

const LAST_YEAR_PUBLISHED = {
  id: 'j-2026',
  status: 'done',
  kind: 'compose',
  videoId: 'v-2026',
  clipPlanId: 'cp-2026',
  completedAt: '2026-04-05T10:00:00+00:00',
  triggeredAt: '2026-04-05T09:00:00+00:00',
};
const THIS_YEAR_PLAN = {
  id: 'j-2027-plan',
  status: 'done',
  kind: 'plan-only',
  videoId: null,
  clipPlanId: 'cp-2027',
  completedAt: '2027-03-20T12:05:00+00:00',
  triggeredAt: '2027-03-20T12:00:00+00:00',
};
const THIS_YEAR_COMPOSE = {
  id: 'j-2027-compose',
  status: 'done',
  kind: 'compose',
  videoId: 'v-2027',
  clipPlanId: 'cp-2027',
  completedAt: '2027-03-20T14:00:00+00:00',
  triggeredAt: '2027-03-20T13:50:00+00:00',
};

test("last year's published video + this year's new plan -> this year is the draft", () => {
  const s = selectPageState({
    ...base,
    hasScripts: true,
    jobs: [THIS_YEAR_PLAN, LAST_YEAR_PUBLISHED],
    videos: [{ id: 'v-2026', jobId: 'j-2026', publishedToWebsite: true }],
  });
  assert.equal(s.kind, 'live-and-draft');
  if (s.kind === 'live-and-draft') {
    assert.equal(s.liveVideoId, 'v-2026');
    assert.equal(s.draftJobId, 'j-2027-plan');
    assert.equal(s.phase, 2);
  }
});

test('both years published -> the NEWEST is live, in either videos order', () => {
  const jobs = [THIS_YEAR_COMPOSE, THIS_YEAR_PLAN, LAST_YEAR_PUBLISHED];
  const videos = [
    { id: 'v-2026', jobId: 'j-2026', publishedToWebsite: true },
    { id: 'v-2027', jobId: 'j-2027-compose', publishedToWebsite: true },
  ];
  for (const ordered of [videos, [...videos].reverse()]) {
    const s = selectPageState({ ...base, hasScripts: true, jobs, videos: ordered });
    assert.equal(s.kind, 'live-and-draft');
    if (s.kind === 'live-and-draft') {
      // This year's video is live, and is NOT also offered as a draft to
      // finish — the phantom-draft-at-Phase-4 bug.
      assert.equal(s.liveVideoId, 'v-2027');
      assert.equal(s.draftJobId, null);
    }
  }
});

test("last year's video stays live while this year's is only part-rendered", () => {
  const s = selectPageState({
    ...base,
    hasScripts: true,
    jobs: [
      { ...THIS_YEAR_PLAN, status: 'generating_plan', clipPlanId: null, completedAt: null },
      LAST_YEAR_PUBLISHED,
    ],
    videos: [{ id: 'v-2026', jobId: 'j-2026', publishedToWebsite: true }],
  });
  assert.equal(s.kind, 'live-and-draft');
  if (s.kind === 'live-and-draft') {
    assert.equal(s.liveVideoId, 'v-2026');
    assert.equal(s.draftJobId, 'j-2027-plan');
  }
});

test('a video published only via a post counts as live', () => {
  const s = selectPageState({
    ...base,
    hasScripts: true,
    jobs: [THIS_YEAR_PLAN, LAST_YEAR_PUBLISHED],
    videos: [{ id: 'v-2026', jobId: 'j-2026', publishedToWebsite: false }],
    posts: [{ videoId: 'v-2026', status: 'published' }],
  });
  assert.equal(s.kind, 'live-and-draft');
  if (s.kind === 'live-and-draft') assert.equal(s.draftJobId, 'j-2027-plan');
});

test('showDraftViewFor: published video stays on the live page by default', () => {
  assert.equal(
    showDraftViewFor({ kind: 'live-at-rest', continueParam: false, phaseParam: null }),
    false,
  );
  assert.equal(
    showDraftViewFor({ kind: 'live-at-rest', continueParam: true, phaseParam: 4 }),
    false,
  );
  assert.equal(
    showDraftViewFor({ kind: 'live-at-rest', continueParam: false, phaseParam: 4 }),
    false,
  );
});

test('showDraftViewFor: live-at-rest + ?phase=2 opens Edit clips', () => {
  assert.equal(
    showDraftViewFor({ kind: 'live-at-rest', continueParam: false, phaseParam: 2 }),
    true,
  );
});

test('showDraftViewFor: live-at-rest + ?phase=4&edit=live opens the stitch editor', () => {
  assert.equal(
    showDraftViewFor({
      kind: 'live-at-rest',
      continueParam: false,
      phaseParam: 4,
      editLive: true,
    }),
    true,
  );
});

test('showDraftViewFor: a draft still opens every phase', () => {
  assert.equal(
    showDraftViewFor({ kind: 'draft-in-progress', continueParam: false, phaseParam: 4 }),
    true,
  );
  assert.equal(
    showDraftViewFor({ kind: 'live-and-draft', continueParam: false, phaseParam: 4 }),
    true,
  );
  assert.equal(
    showDraftViewFor({ kind: 'live-and-draft', continueParam: true, phaseParam: null }),
    true,
  );
});

const phase4Jobs = [
  { id: 'compose-live', videoId: 'v-live', clipPlanId: null },
  { id: 'compose-draft', videoId: 'v-draft', clipPlanId: 'cp-draft' },
];
const phase4Videos = [
  { id: 'v-live', jobId: 'compose-live' },
  { id: 'v-draft', jobId: 'compose-draft' },
];

test('editablePhase4Target: draft compose job when not editing live', () => {
  const t = editablePhase4Target({
    kind: 'draft-in-progress',
    draftJobId: 'compose-draft',
    liveVideoId: null,
    videos: phase4Videos,
    jobs: phase4Jobs,
    editLive: false,
  });
  assert.deepEqual(t, {
    jobId: 'compose-draft',
    videoId: 'v-draft',
    clipPlanId: 'cp-draft',
  });
});

test('editablePhase4Target: live-at-rest + edit=live resolves the published video', () => {
  const t = editablePhase4Target({
    kind: 'live-at-rest',
    draftJobId: null,
    liveVideoId: 'v-live',
    videos: phase4Videos,
    jobs: phase4Jobs,
    editLive: true,
  });
  assert.deepEqual(t, {
    jobId: 'compose-live',
    videoId: 'v-live',
    clipPlanId: null,
  });
});

test('editablePhase4Target: edit=live beats an unrelated draft', () => {
  const t = editablePhase4Target({
    kind: 'live-and-draft',
    draftJobId: 'compose-draft',
    liveVideoId: 'v-live',
    videos: phase4Videos,
    jobs: phase4Jobs,
    editLive: true,
  });
  assert.equal(t?.videoId, 'v-live');
  assert.equal(t?.jobId, 'compose-live');
});

test('editablePhase4Target: live-and-draft without edit=live keeps the draft stitch', () => {
  const t = editablePhase4Target({
    kind: 'live-and-draft',
    draftJobId: 'compose-draft',
    liveVideoId: 'v-live',
    videos: phase4Videos,
    jobs: phase4Jobs,
    editLive: false,
  });
  assert.equal(t?.videoId, 'v-draft');
});

test('editablePhase4Target: null when the draft compose has no video yet', () => {
  const t = editablePhase4Target({
    kind: 'draft-in-progress',
    draftJobId: 'compose-draft',
    liveVideoId: null,
    videos: [],
    jobs: [{ id: 'compose-draft', videoId: null, clipPlanId: null }],
    editLive: false,
  });
  assert.equal(t, null);
});

