// dashboard/src/app/videos/[slug]/page.tsx
//
// Video detail page (spec §3 — 4-state architecture). Legacy
// video page + cookie-based dispatcher removed 2026-05-29 — Yonah
// shipped his first video on this flow so we cut the old one over
// permanently.
//
// Architecture:
//   - Shell data (parsha + jobs + state) fetched before the Suspense boundary
//     so the header + live-strip + stepper paint on first request.
//   - All per-phase and per-state data fetches live in _data/ files and are
//     called from <PhaseBody> (async server component) inside <Suspense>.
//   - <PhaseSkeleton> provides a minimal placeholder while the body streams in.

import { Suspense } from 'react';
import { notFound, redirect } from 'next/navigation';
import { triggerPlanOnly } from '@/app/actions/video-page/trigger-plan-only';
import type { DraftPhase } from '@/lib/page-state';
import { editablePhase4Target } from '@/lib/page-state';
import { fetchPageShellData } from './_data/shell-data';
import { createClient } from '@/lib/supabase/server';
import { getPhase1Props, shouldStartNewPlan, countRenderedClips, scriptTextsDiffer } from './_data/phase-1-data';
import { resolvePlanJobId, editablePlanJobId } from '@/lib/plan-job';
import { getPhase2Props } from './_data/phase-2-data';
import { getPhase4Props } from './_data/phase-4-data';
import { getPhase5Props } from './_data/phase-5-data';
import { getLiveAtRestProps } from './_data/live-at-rest-data';
import { BackToTodayLink } from './_components/back-to-today-link';
import { BilingualHeader } from './_components/bilingual-header';
import { CompressedStepper } from './_components/compressed-stepper';
import { PersistentLiveStrip } from './_components/persistent-live-strip';
import { Phase1ScriptConnected } from './_components/phase-1-script-connected';
import { Phase2PlanReviewConnected } from './_components/phase-2-plan-review-connected';
import { Phase4StitchedConnected } from './_components/phase-4-stitched-connected';
import { Phase5PostConnected } from './_components/phase-5-post-connected';
import { EmptyState } from './_components/empty-state';
import { LiveAtRestConnected } from './_components/live-at-rest-connected';
import { DraftCalloutStrip } from './_components/draft-callout-strip';
import { PlanGeneratingCard } from './_components/plan-generating-card';
import { PhaseErrorBoundary } from './_components/phase-error-boundary';
import type { ShellData } from './_data/shell-data';

interface PageProps {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}


async function fetchPlanFullScript(clipPlanId: string | null): Promise<string | null> {
  if (!clipPlanId) return null;
  const supabase = await createClient();
  const { data } = await supabase
    .from('clip_plans')
    .select('plan_json')
    .eq('id', clipPlanId)
    .maybeSingle();
  const planJson = data?.plan_json;
  if (!planJson || typeof planJson !== 'object') return null;
  const full = (planJson as { full_script?: unknown }).full_script;
  return typeof full === 'string' ? full : null;
}

// ---------------------------------------------------------------------------
// PhaseSkeleton — minimal grey placeholder while PhaseBody streams in.
// ---------------------------------------------------------------------------

function PhaseSkeleton({ phase }: { phase: DraftPhase | null }) {
  const cardCount =
    phase === 1
      ? 1
      : phase === 2 || phase === 3
        ? 3
        : phase === 4
          ? 1
          : phase === 5
            ? 5
            : 2;

  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', gap: 12, marginTop: 16 }}
      aria-busy="true"
      aria-label="Loading…"
    >
      {Array.from({ length: cardCount }).map((_, i) => (
        <div
          key={i}
          style={{
            background: 'var(--linen-100)',
            borderRadius: 'var(--r-md)',
            height: phase === 1 ? 160 : phase === 4 ? 320 : 100,
            animation: 'pulse-navy 1.8s ease-in-out infinite',
          }}
        />
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// PhaseBody — async server component; all per-phase data fetches live here.
// Renders inside <Suspense> so the shell paints first.
// ---------------------------------------------------------------------------

async function PhaseBody({
  phase,
  showDraftView,
  state,
  parsha,
  jobsForState,
  videosForState,
  clipsByJobId,
  statePhase,
  startPlan,
  startPlanScriptId,
  editLive,
}: {
  phase: DraftPhase | null;
  showDraftView: boolean;
  state: ShellData['state'];
  parsha: ShellData['parsha'];
  jobsForState: ShellData['jobsForState'];
  videosForState: ShellData['videosForState'];
  clipsByJobId: ShellData['clipsByJobId'];
  statePhase: ShellData['statePhase'];
  startPlan: boolean;
  startPlanScriptId: string | null;
  /** ?edit=live — live page "Edit clips" / "Edit on-screen text": open the published video. */
  editLive: boolean;
}) {
  // -------------------------------------------------------------------------
  // State: empty
  // -------------------------------------------------------------------------
  if (state.kind === 'empty') {
    return (
      <PhaseErrorBoundary phaseLabel="Empty parsha" parshaSlug={parsha.slug}>
        <EmptyState
          parshaName={parsha.name}
          parshaId={parsha.id}
          parshaSlug={parsha.slug}
        />
      </PhaseErrorBoundary>
    );
  }

  // -------------------------------------------------------------------------
  // Phase 1: Script editor
  // -------------------------------------------------------------------------
  if (showDraftView && phase === 1) {
    // Resolve the script the current draft plan was built from (same plan-only
    // ancestor walk Phase 2 uses) so Phase 1 defaults to THAT script — pressing
    // Generate on a round-trip then reuses the existing plan instead of
    // regenerating from the default and orphaning rendered clips.
    const stateDraftJobId =
      state.kind === 'draft-in-progress' || state.kind === 'live-and-draft'
        ? state.draftJobId
        : null;
    const draftJobId = resolvePlanJobId(jobsForState, stateDraftJobId);
    const draftScriptId =
      jobsForState.find((jj) => jj.id === draftJobId)?.scriptId ?? null;
    // Rendered clips on the draft plan — if the operator regenerates, these are
    // discarded, so Phase 1 warns first (see shouldConfirmDiscard).
    const renderedClipCount = countRenderedClips(jobsForState, clipsByJobId, draftJobId);
    const draftClipPlanId =
      jobsForState.find((jj) => jj.id === draftJobId)?.clipPlanId ?? null;
    const planFullScript = await fetchPlanFullScript(draftClipPlanId);
    const props = getPhase1Props(parsha, draftScriptId, renderedClipCount, planFullScript);
    if (!props) {
      return (
        <PhaseErrorBoundary phaseLabel="Phase 1 (script)" parshaSlug={parsha.slug}>
          <p style={{ color: 'var(--ink-500)' }}>
            Generating the script… check back in a moment.
          </p>
        </PhaseErrorBoundary>
      );
    }
    return (
      <PhaseErrorBoundary phaseLabel="Phase 1 (script)" parshaSlug={parsha.slug}>
        <Phase1ScriptConnected {...props} />
      </PhaseErrorBoundary>
    );
  }

  // -------------------------------------------------------------------------
  // Phase 2: Plan review
  // -------------------------------------------------------------------------
  if (showDraftView && phase === 2) {
    const stateDraftJobId =
      state.kind === 'draft-in-progress' || state.kind === 'live-and-draft'
        ? state.draftJobId
        : null;
    // Same plan-only-ancestor resolution as Phase 3 — the clipPlanId
    // and clip metadata live on the plan-only root, not on the
    // compose/clips-only descendants. Navigating BACK to Phase 2 from
    // Phase 4 used to hit the compose job and fall into an infinite
    // "Starting clip plan…" spinner because compose jobs have no
    // clipPlanId. (2026-06-01 audit alongside the Phase 3 fix.)
    //
    // With no draft — the video is published — this is the LIVE video's plan,
    // so the operator can fix a clip and re-stitch (see editablePlanJobId).
    const liveJobId =
      state.kind === 'live-at-rest' || state.kind === 'live-and-draft'
        ? videosForState.find((v) => v.id === state.liveVideoId)?.jobId ?? null
        : null;
    const draftJobId = editablePlanJobId({
      jobs: jobsForState,
      draftJobId: stateDraftJobId,
      liveJobId,
      editLive,
      startPlan: startPlan && !!startPlanScriptId,
    });
    const draftJobForState = jobsForState.find((jj) => jj.id === draftJobId);
    const clipPlanId = draftJobForState?.clipPlanId ?? null;

    // Intent fast path: user clicked "Generate clip plan" on Phase 1.
    // Two cases trigger an insert here:
    //
    //   1. No draft job yet — first run for this parsha.
    //   2. A draft job exists, but its script_id differs from the one
    //      the operator just selected. They went back, picked a
    //      different alternate, and hit Generate again — that's an
    //      explicit "regenerate plan with new script" request. Without
    //      this case the URL's new script_id is ignored and Phase 2
    //      keeps showing the old plan (Yonah's 2026-05-27 report).
    //
    // The newer plan-only job becomes the current draft via
    // selectPageState's triggered_at-DESC ordering — the old job is
    // orphaned but harmless. We do NOT delete it because its clip rows
    // may still be referenced by in-flight clips-only/regen jobs.
    //
    // Doing the insert in the server component avoids client-side
    // useEffect coordination (which kept users stuck on
    // StartingPlanCard because router.refresh wasn't picking up the
    // new job reliably).
    let planError: string | null = null;
    if (startPlan && startPlanScriptId) {
      // Regenerate the plan (which orphans the current draft's rendered clips)
      // when there's no plan yet, the operator picked a different script, OR
      // they edited the SAME script's draft_text and hit Generate again.
      // See shouldStartNewPlan — id-only reuse is the Back-to-Phase-1 no-op;
      // content compare catches the Toldot 2026-11-09 "shortened script still
      // showed the old 6-clip plan" failure.
      const draftScriptId = draftJobForState?.scriptId ?? null;
      let contentChanged = false;
      if (draftScriptId && draftScriptId === startPlanScriptId && clipPlanId) {
        const currentDraft =
          parsha.scripts.find((s) => s.id === startPlanScriptId)?.draft_text ?? null;
        const planFullScript = await fetchPlanFullScript(clipPlanId);
        contentChanged = scriptTextsDiffer(currentDraft, planFullScript);
      }
      if (
        shouldStartNewPlan({
          draftScriptId,
          requestedScriptId: startPlanScriptId,
          scriptContentChanged: contentChanged,
        })
      ) {
        const result = await triggerPlanOnly(parsha.id, startPlanScriptId);
        if (result.ok) {
          redirect(`/videos/${parsha.slug}?phase=2`);
        }
        planError = result.error ?? 'Unknown error starting clip plan generation.';
      }
    }

    if (planError) {
      return (
        <PhaseErrorBoundary phaseLabel="Phase 2 (plan review)" parshaSlug={parsha.slug}>
          <div
            role="alert"
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              padding: '48px 24px',
              minHeight: 240,
              background: 'var(--linen-50)',
              border: '1px solid var(--tassel)',
              borderRadius: 'var(--r-lg)',
              textAlign: 'center',
            }}
          >
            <div
              aria-hidden="true"
              style={{
                width: 36,
                height: 36,
                borderRadius: '50%',
                background: 'var(--tassel)',
                color: 'white',
                fontSize: 22,
                fontWeight: 700,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                marginBottom: 18,
              }}
            >
              !
            </div>
            <div
              style={{
                fontFamily: 'var(--ff-display)',
                fontSize: 20,
                fontWeight: 500,
                color: 'var(--ink-900)',
                marginBottom: 8,
              }}
            >
              Couldn&apos;t start clip plan generation
            </div>
            <div
              style={{
                fontSize: 13,
                color: 'var(--ink-500)',
                maxWidth: 360,
                lineHeight: 1.5,
                marginBottom: 16,
              }}
            >
              {planError.split('\n')[0].slice(0, 220)}
            </div>
            <a
              href={`/videos/${parsha.slug}?phase=1`}
              style={{
                minHeight: 44,
                padding: '10px 18px',
                fontSize: 14,
                fontWeight: 500,
                background: 'white',
                color: 'var(--navy-700)',
                border: '1px solid var(--navy-700)',
                borderRadius: 8,
                cursor: 'pointer',
                textDecoration: 'none',
                display: 'inline-flex',
                alignItems: 'center',
              }}
            >
              ← Back to script
            </a>
          </div>
        </PhaseErrorBoundary>
      );
    }

    // Plan-only job is queued / generating but hasn't produced the plan yet.
    // Show a calm in-progress card with elapsed time so the operator sees life.
    if (!clipPlanId && draftJobId && draftJobForState) {
      const startedAt = draftJobForState.triggeredAt;
      return (
        <PhaseErrorBoundary phaseLabel="Phase 2 (plan review)" parshaSlug={parsha.slug}>
          <PlanGeneratingCard startedAt={startedAt} jobId={draftJobId} parshaSlug={parsha.slug} />
        </PhaseErrorBoundary>
      );
    }

    if (!clipPlanId || !draftJobId) {

      // Brief in-between state for direct ?phase=2 nav with no intent.
      // Show the same spinner card as PlanGeneratingCard so the
      // operator doesn't see a bare text placeholder.
      return (
        <PhaseErrorBoundary phaseLabel="Phase 2 (plan review)" parshaSlug={parsha.slug}>
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              padding: '48px 24px',
              minHeight: 240,
              background: 'var(--linen-50)',
              border: '1px solid var(--ink-100)',
              borderRadius: 'var(--r-lg)',
              textAlign: 'center',
            }}
          >
            <div
              aria-hidden="true"
              style={{
                width: 36,
                height: 36,
                borderRadius: '50%',
                border: '3px solid var(--ink-100)',
                borderTopColor: 'var(--navy-700)',
                animation: 'spin 0.9s linear infinite',
                marginBottom: 18,
              }}
            />
            <div
              style={{
                fontFamily: 'var(--ff-display)',
                fontSize: 20,
                fontWeight: 500,
                color: 'var(--ink-900)',
                marginBottom: 8,
              }}
            >
              Starting clip plan…
            </div>
            <div style={{ fontSize: 13, color: 'var(--ink-500)', maxWidth: 360, lineHeight: 1.5 }}>
              Setting up the job — the spinner will switch to live progress in a moment.
            </div>
            <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
          </div>
        </PhaseErrorBoundary>
      );
    }

    const props = await getPhase2Props(parsha.slug, draftJobId, clipPlanId);
    return (
      <PhaseErrorBoundary phaseLabel="Phase 2 (plan review)" parshaSlug={parsha.slug}>
        <Phase2PlanReviewConnected
          editingLive={
            editLive
            || state.kind === 'live-at-rest'
          }
          {...props}
        />
      </PhaseErrorBoundary>
    );
  }

  // Phase 3 was retired 2026-06-01 — the redirect at the top of this file
  // converts ?phase=3 → ?phase=2. Phase 3 render block + its component +
  // data fetcher were deleted as part of the Phase 2 (overhaul plan) dead-
  // code purge on 2026-06-04.

  // -------------------------------------------------------------------------
  // Phase 4: Stitched video
  // -------------------------------------------------------------------------
  if (showDraftView && phase === 4) {
    const draftJobId =
      state.kind === 'draft-in-progress' || state.kind === 'live-and-draft'
        ? state.draftJobId
        : null;
    const liveVideoId =
      state.kind === 'live-at-rest' || state.kind === 'live-and-draft'
        ? state.liveVideoId
        : null;
    const target = editablePhase4Target({
      kind: state.kind,
      draftJobId,
      liveVideoId,
      videos: videosForState,
      jobs: jobsForState,
      editLive,
    });
    const editingLive = Boolean(target && liveVideoId && target.videoId === liveVideoId);

    // Same publish-races-state guard as Phase 5, but skip it when ?edit=live
    // is opening the published video itself (there may be no draft compose).
    if (state.kind === 'live-and-draft' && !editingLive && !target) {
      redirect(`/videos/${parsha.slug}`);
    }

    if (!target) {
      return (
        <PhaseErrorBoundary phaseLabel="Phase 4 (stitched video)" parshaSlug={parsha.slug}>
          <p style={{ color: 'var(--ink-500)' }}>
            Stitching in progress… check back in a moment.
          </p>
        </PhaseErrorBoundary>
      );
    }

    const props = await getPhase4Props(target.jobId, target.videoId, target.clipPlanId);
    return (
      <PhaseErrorBoundary phaseLabel="Phase 4 (stitched video)" parshaSlug={parsha.slug}>
        <Phase4StitchedConnected
          parshaSlug={parsha.slug}
          editingLive={editingLive}
          {...props}
        />
      </PhaseErrorBoundary>
    );
  }

  // -------------------------------------------------------------------------
  // Phase 5: Posting
  // -------------------------------------------------------------------------
  if (showDraftView && phase === 5) {
    const draftJobId =
      state.kind === 'draft-in-progress' || state.kind === 'live-and-draft'
        ? state.draftJobId
        : null;
    const draftJobForState = jobsForState.find((jj) => jj.id === draftJobId);
    const draftVideoId = draftJobForState?.videoId ?? null;

    // After Yonah hits "Publish to website" on a Phase 5 draft, the
    // page revalidates and the just-published video is no longer a
    // draft — it's the LIVE row. selectPageState then resolves
    // draftJobId to the next-best candidate (often the plan-only
    // ancestor with no videoId), which crashed Phase 5 into a
    // "Video not yet available" dead-end (Yonah 2026-06-01 Beha'alotcha).
    // The right next surface IS the live-at-rest page — that's where the
    // social-posting controls, captions, and edit-site-info UI live.
    // Redirect to /videos/{slug} (no ?phase) to fall through to the
    // live-at-rest branch.
    if (state.kind === 'live-and-draft' && !draftVideoId) {
      redirect(`/videos/${parsha.slug}`);
    }

    if (!draftJobId || !draftVideoId) {
      return (
        <PhaseErrorBoundary phaseLabel="Phase 5 (posting)" parshaSlug={parsha.slug}>
          <p style={{ color: 'var(--ink-500)' }}>
            Video not yet available… check back in a moment.
          </p>
        </PhaseErrorBoundary>
      );
    }

    const { liveVideoIndex: _unused, ...phase5Props } = await getPhase5Props(
      parsha.slug,
      parsha.id,
      parsha.name,
      draftJobId,
      draftVideoId,
      videosForState,
    );
    return (
      <PhaseErrorBoundary phaseLabel="Phase 5 (posting)" parshaSlug={parsha.slug}>
        <Phase5PostConnected {...phase5Props} />
      </PhaseErrorBoundary>
    );
  }

  // -------------------------------------------------------------------------
  // State: live-at-rest or live-and-draft landing
  // -------------------------------------------------------------------------
  if (state.kind === 'live-at-rest' || state.kind === 'live-and-draft') {
    const liveVideoId = state.liveVideoId;
    const draftJobId = state.kind === 'live-and-draft' ? state.draftJobId : null;

    const props = await getLiveAtRestProps(
      parsha.slug,
      parsha.name,
      parsha.id,
      liveVideoId,
      videosForState,
      clipsByJobId,
      statePhase,
      draftJobId,
    );

    return (
      <PhaseErrorBoundary phaseLabel="Live page" parshaSlug={parsha.slug}>
        <>
          {state.kind === 'live-and-draft' && props.draftStripPhase && (
            <DraftCalloutStrip
              parshaSlug={parsha.slug}
              landingPhase={props.draftStripPhase}
              phase={props.draftStripPhase}
              clipsRendered={props.clipsRendered}
              clipsTotal={props.clipsTotal}
            />
          )}
          <LiveAtRestConnected
            parshaName={props.parshaName}
            parshaId={props.parshaId}
            sourceScriptId={props.sourceScriptId}
            versionLabel={props.versionLabel}
            videoMp4Url={props.videoMp4Url}
            videoMp4SubscribeUrl={props.videoMp4SubscribeUrl}
            thumbPath={props.thumbPath}
            websiteUrl={props.websiteUrl}
            displayTitle={props.displayTitle}
            attribution={props.attribution}
            publishedToWebsiteSince={props.publishedToWebsiteSince}
            platforms={props.platforms}
            parshaSlug={props.parshaSlug}
            videoId={props.videoId}
            siteTitle={props.siteTitle}
            siteSubtitle={props.siteSubtitle}
            siteDescription={props.siteDescription}
            siteWebsiteCaption={props.siteWebsiteCaption}
            siteSpokenScript={props.siteSpokenScript}
            liveJobId={props.liveJobId}
            captions={props.captions}
            youtubeTags={props.youtubeTags}
            socialMetadata={props.socialMetadata}
            initialPosts={props.livePosts}
            postUrls={props.postUrls}
            connectedPlatforms={props.connectedPlatforms}
            youtubeThumbnailUrl={props.youtubeThumbnailUrl}
          />
        </>
      </PhaseErrorBoundary>
    );
  }

  return null;
}

// ---------------------------------------------------------------------------
// Page entry point — renders shell immediately, streams body via Suspense.
// ---------------------------------------------------------------------------

export default async function VideoDetailPageNew({ params, searchParams }: PageProps) {
  const { slug } = await params;
  const sp = await searchParams;

  const continueParam = sp.continue === '1';
  // Phase 3 was retired 2026-06-01 — it was a slimmer post-stitch
  // editor that confused operators expecting the same surface as Phase
  // 2. Any ?phase=3 URL (back buttons, bookmarks, stepper links) now
  // redirects to ?phase=2, the canonical full editor.
  if (Number(sp.phase) === 3) {
    redirect(`/videos/${slug}?phase=2${sp.edit === 'live' ? '&edit=live' : ''}`);
  }
  const phaseParam =
    Number.isInteger(Number(sp.phase)) &&
    Number(sp.phase) >= 1 &&
    Number(sp.phase) <= 5
      ? (Number(sp.phase) as DraftPhase)
      : null;
  const startPlan = sp.start_plan === '1';
  const startPlanScriptId = typeof sp.script === 'string' ? sp.script : null;
  const editLive = sp.edit === 'live';

  const shell = await fetchPageShellData(slug, continueParam, phaseParam, editLive);
  if (!shell) notFound();

  const {
    parsha,
    state,
    videosForState,
    jobsForState,
    clipsByJobId,
    liveStripProps,
    phase,
    statePhase,
    showDraftView,
  } = shell;

  const stepperPhase: DraftPhase | null =
    showDraftView && phase !== null ? phase : null;

  // Empty state: no stepper, no live strip.
  if (state.kind === 'empty') {
    return (
      <div style={{ maxWidth: 620, margin: '0 auto', padding: '24px 16px' }}>
        <BackToTodayLink />
        <BilingualHeader
          hebrewName={parsha.hebrew_name}
          book={parsha.book}
          name={parsha.name}
        />
        <Suspense fallback={null}>
          <PhaseBody
            phase={phase}
            showDraftView={showDraftView}
            state={state}
            parsha={parsha}
            jobsForState={jobsForState}
            videosForState={videosForState}
            clipsByJobId={clipsByJobId}
            statePhase={statePhase}
            startPlan={startPlan}
            startPlanScriptId={startPlanScriptId}
            editLive={editLive}
          />
        </Suspense>
      </div>
    );
  }

  return (
    <div style={{ maxWidth: 620, margin: '0 auto', padding: '24px 16px' }}>
      <BackToTodayLink />
      <BilingualHeader
        hebrewName={parsha.hebrew_name}
        book={parsha.book}
        name={parsha.name}
      />
      {liveStripProps && state.kind === 'live-and-draft' && showDraftView && (
        <PersistentLiveStrip {...liveStripProps} />
      )}
      {stepperPhase !== null && <CompressedStepper currentPhase={stepperPhase} />}

      <Suspense fallback={<PhaseSkeleton phase={stepperPhase} />}>
        <PhaseBody
          phase={phase}
          showDraftView={showDraftView}
          state={state}
          parsha={parsha}
          jobsForState={jobsForState}
          videosForState={videosForState}
          clipsByJobId={clipsByJobId}
          statePhase={statePhase}
          startPlan={startPlan}
          startPlanScriptId={startPlanScriptId}
          editLive={editLive}
        />
      </Suspense>
    </div>
  );
}
