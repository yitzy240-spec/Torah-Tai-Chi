// dashboard/src/lib/page-state.ts
//
// Determines which of the 4 top-level states the page is in for a parsha.
// See spec §3 for the state model and selection rules.

export type PageState =
  | { kind: 'empty' }
  | { kind: 'draft-in-progress'; draftJobId: string | null; phase: DraftPhase }
  | { kind: 'live-at-rest'; liveVideoId: string }
  | { kind: 'live-and-draft'; liveVideoId: string; draftJobId: string | null; phase: DraftPhase };

export type DraftPhase = 1 | 2 | 3 | 4 | 5;

export interface JobForState {
  id: string;
  status: string;
  kind: string | null;
  videoId: string | null;
  clipPlanId: string | null;
  completedAt: string | null;
  triggeredAt: string;
}

export interface PageStateInput {
  /** Any order — selectPageState sorts by triggeredAt DESC itself, because
   *  "which draft is current" is decided by recency and must not depend on
   *  the caller's query happening to carry the right ORDER BY. */
  jobs: JobForState[];
  videos: Array<{ id: string; jobId: string; publishedToWebsite: boolean }>;
  posts: Array<{ videoId: string; status: string }>;
  clipsByJobId: Record<string, Array<{ storagePath: string | null }>>;
  /** True when the parsha has at least one script row. A script-only
   *  parsha (no jobs / videos / posts yet) counts as a Phase 1 draft. */
  hasScripts: boolean;
}

const IN_FLIGHT = new Set([
  'queued',
  'loading_parsha',
  'generating_plan',
  'uploading_refs',
  'generating_clips',
  'verifying',
  'stitching',
]);

/**
 * The `hasScripts` predicate, kept next to the state machine that consumes it
 * because the two have to agree on what "has a script" means.
 *
 * A placeholder row — created by startFromEmpty with draft_text '' so Phase 1
 * has something to bind to — COUNTS. Requiring non-empty draft_text instead
 * (what shell-data did until 2026-08-16) made "Start scripting" a dead end:
 * the row was written, hasScripts stayed false, the page stayed in 'empty',
 * and the empty state's button pushed ?phase=1 into a page that returns
 * EmptyState before it ever looks at the phase param. Yonah: "when I click
 * the button, nothing happens."
 *
 * An empty draft is exactly the state Phase 1 exists to fix, so it must not
 * be the thing that keeps Phase 1 from opening.
 */
export function hasScriptRows(scripts: ReadonlyArray<unknown>): boolean {
  return scripts.length > 0;
}

export function selectPageState(input: PageStateInput): PageState {
  const { jobs, videos, posts, clipsByJobId, hasScripts } = input;

  // A live video = published to website OR has at least one published post.
  //
  // A parsha accumulates one of these per YEAR, so from the second cycle on
  // there are several and "which one is live" has to be the NEWEST, not
  // whichever the videos array happens to list first. shell-data fetches
  // videos with `.in('job_id', …)` and no ORDER BY, so that was row order —
  // a coin flip. Landing on last year's video made this year's freshly
  // published one a phantom draft (it isn't the single liveVideo, so its
  // compose job matches isDoneUnpublished) and the page showed the live
  // video as unfinished work at Phase 4, with last year's on the live strip.
  const liveVideos = videos
    .filter(
      (v) =>
        v.publishedToWebsite ||
        posts.some((p) => p.videoId === v.id && p.status === 'published'),
    )
    .map((v) => ({
      video: v,
      triggeredAt: jobs.find((j) => j.id === v.jobId)?.triggeredAt ?? '',
    }))
    .sort((a, b) =>
      a.triggeredAt < b.triggeredAt ? 1 : a.triggeredAt > b.triggeredAt ? -1 : 0,
    );
  const liveVideo = liveVideos[0]?.video;

  // A draft = any in-flight job, OR a done job whose video isn't yet live
  // (needs review/posting), OR a done plan-only job still awaiting clip rendering.
  //
  // clips-only is excluded from draft detection — it's a sub-action on an
  // existing plan (the operator's per-card "Generate this clip" or the
  // bottom "Generate remaining N clips" CTA), not a standalone workflow.
  // If Modal happens to write a video row for a clips-only run (single-clip
  // preview mp4 etc.), letting it count as a draft would hijack the page
  // into PlanGeneratingCard with the clips-only's elapsed time and no
  // clip_plan_id to bind to. The owning plan-only job is the canonical
  // draft for the parsha; clips-only's progress shows up through the
  // clips.storage_path realtime path on the Phase 2/3 cards.
  const isDraftKind = (k: string | null) =>
    k === null || k === 'parsha' || k === 'plan-only' || k === 'compose' || k === 'video_topic';
  // EVERY live video, not just the newest. This set is what keeps a
  // published video from being read back as an unpublished draft, and last
  // year's video is every bit as published as this year's.
  const liveVideoIds = new Set(liveVideos.map((lv) => lv.video.id));

  // Cutoff: a "draft" compose/parsha must have been triggered AFTER the
  // live video's job. Without this, every previous compose attempt for
  // a parsha (e.g. v3-draft → v3-publish → v4-publish leaves v3-draft
  // forever flagged as "the unpublished draft") permanently kicks the
  // page into Phase 5 of the older draft instead of the live-at-rest
  // surface. Yonah 2026-06-02: Beha had a compose at 13:27 followed by
  // a published compose at 14:34 — the 13:27 one kept showing as the
  // current draft, so /videos/beha-alotcha?phase=5 rendered the SiteCard
  // for the older draft with isLive=false ("not yet published") even
  // though v4 was live on torahtaichi.com. Job triggered_at is the
  // right ordering signal — video.created_at would also work but jobs
  // is already on the input shape.
  const liveJobTriggeredAt = liveVideo
    ? jobs.find((j) => j.id === liveVideo.jobId)?.triggeredAt ?? null
    : null;
  const isAfterLive = (j: { triggeredAt: string }) =>
    liveJobTriggeredAt === null || j.triggeredAt > liveJobTriggeredAt;

  // Same cutoff for in-flight and plan-only-awaiting: a stale queued
  // job from before the publish point isn't a current draft. Pairs with
  // the /videos page staleness filter (2h) — that's a UI-list defense;
  // this is the parsha-state-of-the-world correctness.
  const isInFlight = (j: JobForState) =>
    IN_FLIGHT.has(j.status) && isDraftKind(j.kind) && isAfterLive(j);

  const isDoneUnpublished = (j: JobForState) =>
    j.status === 'done' &&
    isDraftKind(j.kind) &&
    j.kind !== 'plan-only' &&
    j.videoId !== null &&
    !liveVideoIds.has(j.videoId) &&
    isAfterLive(j);

  const isPlanOnlyAwaiting = (j: JobForState) =>
    j.kind === 'plan-only' && j.status === 'done' && !j.videoId && isAfterLive(j);

  // MOST RECENT candidate wins, whichever class it falls into.
  //
  // This used to be `inFlightJob ?? doneUnpublished ?? planOnlyAwaiting` —
  // three separate finds, resolved by job CLASS before recency. That made a
  // stranded render permanently outrank every newer plan for the parsha:
  //
  //   Bereishit had an old test render — done, with a video, never published,
  //   so it matched isDoneUnpublished forever. Yonah then wrote his own
  //   script. While his plan-only job was generating it matched isInFlight
  //   and the page followed it correctly; the moment it finished it dropped
  //   to isPlanOnlyAwaiting, the LAST class, and the 6-month-old test render
  //   took the page back. His plan was generated correctly from his script
  //   and sat in clip_plans, simply never pointed at — so Phase 2 showed the
  //   AI variant's clips and every render came from that. "Every time I try
  //   to generate the clips with the script, it is going back to the one you
  //   made" (Yonah, 2026-10-04).
  //
  // There is no case where an OLDER job in a higher-priority class should
  // beat a newer draft: a stale queued job hijacking the page is the same
  // bug wearing the other hat. isAfterLive only guards this when a live
  // video exists, and a never-published test render means there is none.
  const draftJob = [...jobs]
    .sort((a, b) => (a.triggeredAt < b.triggeredAt ? 1 : a.triggeredAt > b.triggeredAt ? -1 : 0))
    .find((j) => isInFlight(j) || isDoneUnpublished(j) || isPlanOnlyAwaiting(j));

  // Script-only draft: the parsha has scripts but no job has been queued
  // yet. Tap "Start scripting" → script row inserted → land here. The
  // user edits the script in Phase 1; the job is born when they advance.
  const scriptOnlyDraft = hasScripts && !draftJob;

  if (!liveVideo && !draftJob && !scriptOnlyDraft) return { kind: 'empty' };

  if (draftJob) {
    const phase = phaseFor(draftJob, clipsByJobId[draftJob.id] ?? []);
    if (liveVideo) {
      return { kind: 'live-and-draft', liveVideoId: liveVideo.id, draftJobId: draftJob.id, phase };
    }
    return { kind: 'draft-in-progress', draftJobId: draftJob.id, phase };
  }

  if (scriptOnlyDraft) {
    if (liveVideo) {
      return { kind: 'live-and-draft', liveVideoId: liveVideo.id, draftJobId: null, phase: 1 };
    }
    return { kind: 'draft-in-progress', draftJobId: null, phase: 1 };
  }

  return { kind: 'live-at-rest', liveVideoId: liveVideo!.id };
}

function phaseFor(
  job: { status: string; kind: string | null; videoId: string | null; clipPlanId: string | null },
  clips: Array<{ storagePath: string | null }>,
): DraftPhase {
  if (job.videoId) return 4; // Stitched video exists
  // Phase 3 was retired 2026-06-01 — it was a slimmer post-stitch
  // editor that confused operators expecting the same surface as
  // Phase 2. Clips that have rendered but not yet been composed now
  // resolve to Phase 2 (the full editor with version chips), where
  // the operator can keep iterating or trigger compose.
  if (clips.length > 0 && clips.some((c) => c.storagePath)) return 2;
  // Plan-only job (queued / generating_plan / done) → Phase 2.
  // This is the "plan being generated, then reviewed" surface — clipPlanId
  // may be null while Modal is still generating; the Phase 2 UI handles that
  // with a spinner + "Clip plan being generated…" copy.
  if (job.kind === 'plan-only') return 2;
  if (
    job.clipPlanId !== null ||
    job.status === 'done' ||
    ['generating_clips', 'verifying', 'stitching'].includes(job.status)
  )
    return 2; // Plan exists (or being acted on)
  return 1; // Script only
}


/**
 * Whether the per-phase draft editors (script / clips / stitch / post)
 * should render, vs the live-at-rest landing.
 *
 * A published video with no draft is live-at-rest. The live page's
 * "Edit clips" (?phase=2) and "Edit on-screen text" (?phase=4&edit=live)
 * are the only ways into those editors without starting a new draft.
 */
export function showDraftViewFor(args: {
  kind: PageState['kind'];
  continueParam: boolean;
  phaseParam: DraftPhase | null;
  editLive?: boolean;
}): boolean {
  const { kind, continueParam, phaseParam, editLive = false } = args;
  if (kind === 'draft-in-progress') return true;
  if (kind === 'live-and-draft' && (continueParam || phaseParam !== null)) {
    return true;
  }
  if (kind === 'live-at-rest' && phaseParam === 2) return true;
  if (kind === 'live-at-rest' && phaseParam === 4 && editLive) return true;
  return false;
}

export type Phase4Target = {
  jobId: string;
  videoId: string;
  clipPlanId: string | null;
};

/**
 * The compose job + video Phase 4 should open.
 *
 * ?edit=live (from the live page's "Edit on-screen text", or carried
 * forward from "Edit clips") always means the LIVE published row, even
 * if an unrelated draft exists. Otherwise the current draft's compose
 * job, as before.
 */
export function editablePhase4Target(args: {
  kind: PageState['kind'];
  draftJobId: string | null;
  liveVideoId: string | null;
  videos: readonly { id: string; jobId: string }[];
  jobs: readonly { id: string; videoId: string | null; clipPlanId: string | null }[];
  editLive: boolean;
}): Phase4Target | null {
  const liveVideo = args.liveVideoId
    ? args.videos.find((v) => v.id === args.liveVideoId)
    : undefined;

  if (args.editLive && liveVideo) {
    const job = args.jobs.find((j) => j.id === liveVideo.jobId);
    return {
      jobId: liveVideo.jobId,
      videoId: liveVideo.id,
      clipPlanId: job?.clipPlanId ?? null,
    };
  }

  if (args.draftJobId) {
    const job = args.jobs.find((j) => j.id === args.draftJobId);
    const videoId = job?.videoId ?? null;
    if (job && videoId) {
      return {
        jobId: job.id,
        videoId,
        clipPlanId: job.clipPlanId ?? null,
      };
    }
  }

  return null;
}

