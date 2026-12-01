// dashboard/src/app/videos/[slug]/_components/phase-2-plan-review.tsx
//
// Phase 2: Plan review. Each clip is a compact card:
//   - Header: clip label + duration input + remove (×)
//   - Voiceover textarea (primary surface, auto-sized, no label)
//   - WPS indicator
//   - Action chip row: ▸ Scene direction · + Move · + Refs
//     · Scene direction expands inline within the card
//     · Move opens MotionPickerSheet (bottom sheet)
//     · Refs opens ReferenceImagePickerSheet (bottom sheet)
//   - Chain-broken note (compact, only when relevant)
//
// Two ways to generate:
//   - Sticky bottom CTA — primary, filled navy. Context-aware:
//       0 rendered    → "Generate all N clips →"
//       partial done  → "Generate M remaining clips →" (only fires the
//                       unrendered subset so the operator doesn't re-pay
//                       for clips they already rendered one-by-one)
//       all rendered  → "Continue to clip review →" (just advances to
//                       Phase 3; no Modal call)
//   - Per-card "▶ Generate this clip" (secondary, outlined navy) —
//     for the operator who wants to render one clip at a time, review,
//     then continue. STRICTLY SEQUENTIAL: clip N's button is disabled
//     until clip N-1 has a rendered mp4. This is non-negotiable —
//     scene-group chaining uses clip N-1's last frame as clip N's
//     first frame for visual continuity; rendering out of order gives
//     Seedance a fresh roll of the room and produces a visible cut at
//     the boundary (the bug clips_only_job scene-group chaining was
//     shipped to fix in 2026-05-20). Disabled state shows a small
//     italic hint ("Generate clip N first") instead of the button.
//     Hidden entirely once the clip has rendered; a quiet jade
//     "✓ Rendered" tick takes its place. Re-render lives in Phase 3.
//
// Per-card failure detection: the operator-fired clips-only job is
// watched via useRealtimeRow so a Modal crash (asyncio, OOM, etc.)
// surfaces a toast with the error + a 'View log' link instead of
// spinning forever. A 4-minute hard timeout backs that up in case
// both realtime channels drop silently.
//
// Realtime subscription on clips via useRealtimeRows.

'use client';
import { CLIP_DURATION_MIN_S, CLIP_DURATION_MAX_S } from '@/lib/clip-duration';
import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';
import { toast } from 'sonner';
import { useLocalStorageDraft } from '@/hooks/use-localstorage-draft';
import { useOptimisticSave } from '@/hooks/use-optimistic-save';
import { useJobStream } from '@/hooks/use-job-stream';
import { useRealtimeRows } from '@/hooks/use-realtime-rows';
import {
  broadcastChannel,
  BROADCAST_EVENT_NAME,
  type JobEvent,
  isTerminalStage,
} from '@/lib/job-event-types';
import { analyzeClip } from '@/lib/word-count';
import { humanizeRenderError } from '@/lib/humanize-render-error';
import type { TaiChiMove } from '@/lib/tai-chi-moves';
import { updateClipText } from '@/app/actions/update-clip-text';
import { savePlanClipMotion } from '@/app/actions/video-page/save-plan-clip-motion';
import { savePlanClipRefs } from '@/app/actions/video-page/save-plan-clip-refs';
import { removePlanClip } from '@/app/actions/video-page/remove-plan-clip';
import { breakClipChain } from '@/app/actions/video-page/break-clip-chain';
import { triggerClips } from '@/app/actions/video-page/trigger-clips';
import { MotionPickerSheet } from './_shared/motion-picker-sheet';
import {
  ReferenceImagePickerSheet,
  type RefImage,
} from './_shared/reference-image-picker-sheet';
import { TierPickerSheet, type TierChoice } from './_shared/tier-picker-sheet';
import { BottomSheet } from './bottom-sheet';
import { estimateSeedanceCost } from '@/lib/seedance-pricing';
import type { Resolution, ModelTier } from '@/lib/seedance-pricing';
import type { ClipVersion, PendingRender } from '../_data/phase-2-data';
import type { LastFailedRender } from '@/lib/render-outcome';
import { versionNumberOf } from '@/lib/clip-versions';
import { shouldConfirmRerender, rerenderConfirmMessage } from '@/lib/rerender-confirm';
import { cancelJob } from '@/app/actions/cancel-job';
import { publicVideoUrl } from '@/lib/storage-url';
import { composeVideo } from '@/app/actions/compose-video';

const MAX_REF_IMAGES = 9;
// 4..15 from the shared module — Kie's Seedance rejects <4 with a 422
// ("Invalid duration"). This used to be 3, which the UI happily accepted
// and the renderer always refused (Yonah, Ha'azinu 2026-09-13).
const DURATION_MIN = CLIP_DURATION_MIN_S;
const DURATION_MAX = CLIP_DURATION_MAX_S;

interface Clip {
  id: string;
  index: number;
  voiceover: string;
  visual_prompt: string;
  duration_s: number | null;
  storage_path: string | null;
  motion_ref_slug: string | null;
  reference_image_paths: string[] | null;
  chain_broken: boolean;
}

interface Props {
  parshaSlug: string;
  jobId: string; // the plan-only job — used to subscribe to clip updates
  clipPlanId: string;
  initialClips: Clip[]; // sorted by index
  /** All rendered versions per clip index, newest first. Drives chips
   *  + player. Separate from initialClips so useRealtimeRows refetches
   *  don't clobber the player; the merge happens at display time. */
  initialVersionsByIndex: Record<number, ClipVersion[]>;
  /** In-flight clips-only renders per index. Each clip card seeds its
   *  rendering state from this on mount, so a refresh during an active
   *  render no longer wipes the spinner (and stops the operator from
   *  re-firing Modal on a clip that's still going). */
  initialPendingByIndex: Record<number, PendingRender>;
  /** Newest unsuperseded failed render per index (lib/render-outcome). */
  initialLastFailedByIndex: Record<number, LastFailedRender>;
  initialResolution: Resolution; // default tier comes from the plan-only job (or fallback)
  initialModelTier: ModelTier;
  moves: TaiChiMove[]; // server-fetched library, passed in from page-new
  refImageLibrary: RefImage[]; // server-fetched, passed in from page-new
  onAdvance: () => void; // called after triggering all clips
  onBack: () => void;
  /** Opens the published video's stitch editor without starting a new compose. */
  onEditLiveText?: () => void;
}

export function Phase2PlanReview({
  parshaSlug,
  jobId,
  clipPlanId,
  initialClips,
  initialVersionsByIndex,
  initialPendingByIndex,
  initialLastFailedByIndex,
  initialResolution,
  initialModelTier,
  moves,
  refImageLibrary,
  onAdvance,
  onBack,
  onEditLiveText,
}: Props) {
  const [generating, setGenerating] = useState(false);
  // Tier state owned here so the picker + cost estimate + Generate handoff
  // share a single source of truth. Initialized from the plan-only job's
  // saved tier (or the NULL fallback). Picking a new option in the sheet
  // updates this, the cost line recomputes, and the next render fires at
  // the chosen tier (written to the clips-only job row in trigger-clips).
  const [tier, setTier] = useState<TierChoice>({
    resolution: initialResolution,
    modelTier: initialModelTier,
  });
  const [tierPickerOpen, setTierPickerOpen] = useState(false);
  const router = useRouter();

  // Progressive clearing for "Generate all" (and any other multi-clip
  // pending render). The per-card job listener watches the JOB row, but
  // the job only flips to status='done' once EVERY clip has rendered —
  // so without this subscription, every card stays spinning for the
  // full 10–13 minutes even if clip 1 actually finished after 2.
  //
  // We collect the unique in-flight job ids from initialPendingByIndex
  // and subscribe to clip INSERTs under each one. Modal writes each
  // rendered clip atomically with storage_path set (modal_app.py line
  // 6058-6071), so every clip landing produces exactly one INSERT we
  // care about. On INSERT we router.refresh() — the server re-runs
  // phase-2-data, which now sees that clip in versionsByIndex and
  // removes its index from initialPendingByIndex. The affected card's
  // sync effect (see PlanClipCard) then clears its local spinner.
  // (Yonah 2026-06-02: "they wont return at the same time, so they
  // should clear up as they finish.")
  const pendingJobIds = useMemo(
    () =>
      Array.from(
        new Set(Object.values(initialPendingByIndex).map((p) => p.jobId)),
      ),
    [initialPendingByIndex],
  );
  useEffect(() => {
    if (pendingJobIds.length === 0) return;
    const supabase = createClient();
    const channels = pendingJobIds.map((pjId) =>
      supabase
        .channel(broadcastChannel(pjId), { config: { broadcast: { self: false, ack: false } } })
        .on('broadcast', { event: BROADCAST_EVENT_NAME }, (msg) => {
          const payload = msg.payload as JobEvent;
          // Refresh on terminal completions OR per-clip completions so the
          // operator sees new versions land immediately.
          if (isTerminalStage(payload.stage) || payload.stage === 'clip_done') {
            router.refresh();
          }
        })
        .subscribe(),
    );
    return () => {
      channels.forEach((ch) => supabase.removeChannel(ch));
    };
  }, [pendingJobIds, router]);

  // Backstop for the subscription above, which is Broadcast-only. Broadcast
  // is fire-and-forget with no replay, so any message published while this
  // client is disconnected — a backgrounded phone, a network blip — is lost
  // permanently, and nothing else refreshes the grid. That also covers the
  // cards seeded from initialPendingByIndex on a fresh load, whose render
  // may have finished before the page was even opened.
  //
  // Visible tabs only, and only while renders are actually in flight, per
  // the 2026-06/09 Supabase disk-IO audits — an idle Phase 2 generates
  // nothing. Returning to the tab refreshes immediately, which is the case
  // that actually bites.
  useEffect(() => {
    if (pendingJobIds.length === 0) return;
    const id = setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      router.refresh();
    }, 30_000);
    function onVisible() {
      if (document.visibilityState === 'visible') router.refresh();
    }
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [pendingJobIds, router]);

  // Realtime tracks ONLY the plan-only's own clip rows (those carry the
  // editable metadata — voiceover, scene direction, motion ref, etc.).
  // The rendered mp4 paths live in separate rows under clips-only
  // child jobs; they're carried in via initialVersionsByIndex from the
  // server and never overwritten by realtime refetches. We resolve
  // 'which storage_path to display' at the card level, factoring in
  // the operator's per-clip version selection (localStorage-backed).
  const rawClips = useRealtimeRows<Clip>('clips', 'job_id', jobId, initialClips).sort(
    (a, b) => a.index - b.index,
  );
  const clips = rawClips.map((c) => {
    const versions = initialVersionsByIndex[c.index] ?? [];
    // For the prev-rendered gating, treat the clip as 'rendered' if
    // ANY version exists. Selection happens per-card below.
    const hasAnyVersion = versions.length > 0;
    return {
      ...c,
      storage_path: hasAnyVersion ? versions[0].storagePath : c.storage_path,
    };
  });

  const totalDurationS = clips.reduce((s, c) => s + (c.duration_s ?? 0), 0);
  const totalCostEstimateUsd =
    totalDurationS > 0 ? estimateSeedanceCost(totalDurationS, tier.resolution, tier.modelTier) : null;
  const tierLabel = `${tier.resolution} ${tier.modelTier === 'standard' ? 'Standard' : 'Fast'}`;

  // Bottom-button state machine, derived from how many clips have a
  // rendered mp4 already:
  //   0 done       → "Generate all N clips →"             fires triggerClips(planId, null)
  //   1..N-1 done  → "Generate M remaining clips →"       fires triggerClips(planId, [unrenderedIndexes])
  //   all N done   → "Stitch video →"                     fires composeVideo with the operator's
  //                                                       per-clip version selections from
  //                                                       localStorage, then advances to Phase 4
  // This stops "Generate all" from re-spending Kie credits on clips the
  // operator has already rendered one-by-one, and turns the all-done CTA
  // into the actual stitch trigger so the operator never has to do it
  // manually (nothing else in the new editor flow fires compose).
  const renderedIndexes = clips.filter((c) => !!c.storage_path).map((c) => c.index);
  const unrenderedIndexes = clips.filter((c) => !c.storage_path).map((c) => c.index);
  const allRendered = clips.length > 0 && unrenderedIndexes.length === 0;
  const someRendered = renderedIndexes.length > 0 && unrenderedIndexes.length > 0;
  const bottomLabel = allRendered
    ? 'Stitch video →'
    : someRendered
      ? `Generate ${unrenderedIndexes.length} remaining ${unrenderedIndexes.length === 1 ? 'clip' : 'clips'} →`
      : `Generate all ${clips.length} clips →`;

  // Read the operator's localStorage per-clip selection. If they haven't
  // explicitly picked, fall back to the newest version per index. Empty
  // string means 'no version exists for this index' which would block
  // the compose call below — the all-rendered gate prevents that.
  function resolveSelectedClipIds(): string[] {
    const ids: string[] = [];
    for (let i = 0; i < clips.length; i++) {
      const versions = initialVersionsByIndex[i] ?? [];
      if (versions.length === 0) return [];
      const key = `plan.${parshaSlug}.${clips[i].id}.selected_clip_id`;
      const stored = typeof window !== 'undefined' ? window.localStorage.getItem(key) : null;
      const picked = stored && versions.some((v) => v.clipId === stored)
        ? stored
        : versions[0].clipId;
      ids.push(picked);
    }
    return ids;
  }

  async function handleBottomAction() {
    if (allRendered) {
      setGenerating(true);
      try {
        const clipIds = resolveSelectedClipIds();
        if (clipIds.length !== clips.length) {
          toast.error('Could not resolve all clip versions. Refresh and try again.');
          return;
        }
        const result = await composeVideo({ referenceJobId: jobId, clipIds });
        if ('error' in result) {
          toast.error("Couldn't start stitching.", { description: result.error });
          return;
        }
        // Compose job is queued; navigate to Phase 4 where the operator
        // watches the stitched video (and the realtime sub on the video
        // row picks up mp4_path when Modal finishes the stitch).
        onAdvance();
      } catch (e) {
        toast.error("Couldn't start stitching.", { description: (e as Error).message });
      } finally {
        setGenerating(false);
      }
      return;
    }
    setGenerating(true);
    try {
      // null when nothing rendered yet (Modal handles "all clips" internally);
      // explicit subset otherwise so we only spend on what's missing.
      const indexesToRender = someRendered ? unrenderedIndexes : null;
      const result = await triggerClips(clipPlanId, indexesToRender, tier);
      if ('error' in result) {
        toast.error("Couldn't start clip generation.", { description: result.error });
        return;
      }
      // Stay on Phase 2 — per-card spinners + version chips already
      // communicate render progress. Advancing here would land the
      // operator on Phase 4's "Stitching in progress…" placeholder
      // even though no compose ran (misleading). Only the all-rendered
      // composeVideo branch above legitimately advances.
    } catch (e) {
      toast.error("Couldn't start clip generation.", {
        description: (e as Error).message,
      });
    } finally {
      setGenerating(false);
    }
  }

  return (
    <section>
      {/* Header strip: two-line so cost can't truncate on narrow widths */}
      <div style={{ marginBottom: 18 }}>
        <div
          style={{
            fontFamily: 'var(--ff-display)',
            fontSize: 17,
            fontWeight: 500,
            color: 'var(--ink-900)',
            letterSpacing: '-0.01em',
          }}
        >
          {clips.length} {clips.length === 1 ? 'clip' : 'clips'}
        </div>
        {totalCostEstimateUsd !== null && (
          <div
            style={{
              fontFamily: 'var(--ff-display)',
              fontStyle: 'italic',
              fontSize: 12.5,
              color: 'var(--ink-500)',
              marginTop: 2,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              flexWrap: 'wrap',
            }}
          >
            <span>~${totalCostEstimateUsd.toFixed(2)} estimated at</span>
            <button
              type="button"
              onClick={() => setTierPickerOpen(true)}
              aria-label="Change render quality"
              style={{
                background: 'none',
                border: 'none',
                padding: '4px 8px',
                margin: 0,
                fontFamily: 'inherit',
                fontStyle: 'inherit',
                fontSize: 'inherit',
                color: 'var(--navy-700)',
                textDecoration: 'underline',
                textUnderlineOffset: 3,
                cursor: 'pointer',
                minHeight: 32,
                borderRadius: 4,
              }}
            >
              {tierLabel} ▸
            </button>
          </div>
        )}
      </div>

      {clips.map((c, i) => (
        <PlanClipCard
          key={c.id}
          clip={c}
          clipPlanId={clipPlanId}
          parshaSlug={parshaSlug}
          moves={moves}
          refImageLibrary={refImageLibrary}
          versions={initialVersionsByIndex[c.index] ?? []}
          // Sequential gate: clip N's per-card generate is enabled only
          // when N-1 has a rendered mp4. Without this, an operator who
          // tapped 'Generate this clip' on clip 3 before clip 2 would
          // break scene-group chaining (clip 3's first_frame_url would
          // not be clip 2's last frame, giving Seedance a fresh roll of
          // the room and producing visual discontinuity at the cut).
          // Clip 0 has no predecessor, always enabled.
          prevRendered={i === 0 || !!clips[i - 1].storage_path}
          prevIndex={i === 0 ? null : i - 1}
          tier={tier}
          initialPending={initialPendingByIndex[c.index] ?? null}
          initialLastFailed={initialLastFailedByIndex[c.index] ?? null}
        />
      ))}

      {/* Sticky bottom action bar per spec §7 */}
      <div
        style={{
          position: 'sticky',
          bottom: 0,
          background: 'white',
          borderTop: '1px solid var(--ink-100)',
          padding: '10px 0 max(16px, env(safe-area-inset-bottom))',
          marginTop: 16,
        }}
      >
        {/* Primary: filled navy. Label + behavior changes based on render
            state — generate-all, generate-remaining, or advance to Phase 3. */}
        <button
          type="button"
          onClick={handleBottomAction}
          disabled={generating}
          style={{
            width: '100%',
            minHeight: 48,
            fontSize: 15,
            fontWeight: 500,
            background: 'var(--navy-700)',
            color: 'var(--linen-50)',
            border: 'none',
            borderRadius: 10,
            padding: 14,
            cursor: generating ? 'wait' : 'pointer',
            opacity: generating ? 0.7 : 1,
          }}
        >
          {generating ? 'Starting…' : bottomLabel}
        </button>
        <div style={{ textAlign: 'center', marginTop: 8 }}>
          <button
            type="button"
            onClick={onBack}
            style={{
              background: 'none',
              border: 'none',
              color: 'var(--ink-500)',
              textDecoration: 'underline',
              fontSize: 13,
              cursor: 'pointer',
              minHeight: 44,
              padding: '0 8px',
            }}
          >
            ← Back to script
          </button>
          {onEditLiveText && (
            <div>
              <button
                type="button"
                onClick={onEditLiveText}
                style={{
                  background: 'none',
                  border: 'none',
                  color: 'var(--ink-500)',
                  textDecoration: 'underline',
                  fontSize: 13,
                  cursor: 'pointer',
                  minHeight: 44,
                  padding: '0 8px',
                }}
              >
                Edit on-screen text of the live video →
              </button>
            </div>
          )}
        </div>
      </div>

      <TierPickerSheet
        open={tierPickerOpen}
        onOpenChange={setTierPickerOpen}
        current={tier}
        totalDurationS={totalDurationS}
        onPick={setTier}
      />
    </section>
  );
}

// ---------------------------------------------------------------------------
// Per-clip card
// ---------------------------------------------------------------------------

interface CardProps {
  clip: Clip;
  clipPlanId: string;
  parshaSlug: string;
  moves: TaiChiMove[];
  refImageLibrary: RefImage[];
  versions: ClipVersion[]; // all rendered versions for this clip index, newest first
  prevRendered: boolean; // true if the prior clip has an mp4 (or this is clip 0)
  prevIndex: number | null; // 0-based index of the prior clip, null on clip 0
  tier: TierChoice; // chosen render tier — passed into triggerClips
  /** Server-fetched in-flight render for this index, if any. The card
   *  seeds its spinner state from this so a refresh during render shows
   *  the spinner instead of an idle Re-render button. Null when no
   *  clips-only job is in flight for this index. */
  initialPending: PendingRender | null;
  /** Server-derived: this clip's last render failed and nothing has
   *  superseded it. Seeds the failure banner so a refresh keeps saying so. */
  initialLastFailed: LastFailedRender | null;
}

function PlanClipCard({ clip, clipPlanId, parshaSlug, moves, refImageLibrary, versions, prevRendered, prevIndex, tier, initialPending, initialLastFailed }: CardProps) {
  const router = useRouter();
  const [motionPickerOpen, setMotionPickerOpen] = useState(false);

  // Per-card version selection. Default = newest (versions[0]). Persisted
  // in localStorage so the operator's pick survives refresh. When a new
  // render lands and the operator hasn't manually picked an older one,
  // we auto-advance the selection to the new newest (see effect below).
  const versionLsKey = `plan.${parshaSlug}.${clip.id}.selected_clip_id`;
  const [selectedClipId, setSelectedClipId] = useState<string | null>(() => {
    if (typeof window === 'undefined') return versions[0]?.clipId ?? null;
    const stored = window.localStorage.getItem(versionLsKey);
    // Only honor a stored pick if it's still one of the current versions.
    if (stored && versions.some((v) => v.clipId === stored)) return stored;
    return versions[0]?.clipId ?? null;
  });
  const selectedVersion =
    versions.find((v) => v.clipId === selectedClipId) ?? versions[0] ?? null;
  const isOnLatest = selectedVersion?.clipId === versions[0]?.clipId;

  function pickVersion(clipId: string) {
    setSelectedClipId(clipId);
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(versionLsKey, clipId);
    }
  }

  // Auto-jump to the newest version when a re-render lands — but only
  // if the operator was already on the latest before (no manual pick).
  // Otherwise respect their explicit selection.
  useEffect(() => {
    if (versions.length === 0) return;
    if (typeof window === 'undefined') return;
    const stored = window.localStorage.getItem(versionLsKey);
    if (!stored) {
      setSelectedClipId(versions[0].clipId);
    }
  }, [versions, versionLsKey]);

  const [refPickerOpen, setRefPickerOpen] = useState(false);
  const [removeSheetOpen, setRemoveSheetOpen] = useState(false);
  const [sceneExpanded, setSceneExpanded] = useState(false);
  const [motionSlug, setMotionSlug] = useState<string | null>(clip.motion_ref_slug);
  const [refPaths, setRefPaths] = useState<string[]>(clip.reference_image_paths ?? []);
  const [chainBroken, setChainBroken] = useState<boolean>(clip.chain_broken);
  const [removing, setRemoving] = useState(false);
  const [breakingChain, setBreakingChain] = useState(false);
  // Per-clip render state. Cleared by ANY of:
  //   1. liveJob.status === 'done' (success — realtime + poll on the
  //      clips-only job we triggered). On done we also router.refresh()
  //      so the server re-fetches phase-2-data and the inline player
  //      picks up the new storage_path (the rendered clip lives in a
  //      separate row under the clips-only job_id; the realtime sub on
  //      plan-only's clip rows won't see it without a refresh).
  //   2. liveJob.status === 'failed' (Modal crashed, Kie rejected, etc.)
  //   3. clip.storage_path appears (defensive — first-time generation
  //      against a clean plan; rarely fires for re-renders since the
  //      plan-only row's storage_path stays null)
  // No hard timeout — both signals have defensive 10s polling now, so
  // a stuck spinner means the job is genuinely still running (or in the
  // rare case Modal never picked up the trigger, which the operator
  // can resolve by refreshing or tapping Generate again). Showing
  // elapsed time + a soft 'taking longer than usual' hint after 8 min
  // gives them the context without us pretending to know it failed.
  // Seed render state from the server-fetched in-flight job, if any.
  // Without this, a refresh mid-render wipes the spinner (the previous
  // local state never survived) and the card snaps back to an enabled
  // Re-render button — Yonah's 2026-06-02 Beha'alotcha clip-4 report
  // (he refreshed, saw the OLD version with a clickable Re-render, and
  // was one tap away from spending a second Kie render on the same clip).
  const [thisRendering, setThisRendering] = useState<boolean>(() => initialPending !== null);
  const [liveJobId, setLiveJobId] = useState<string | null>(
    () => initialPending?.jobId ?? null,
  );
  const [renderStartedAt, setRenderStartedAt] = useState<number | null>(
    () => (initialPending ? new Date(initialPending.startedAt).getTime() : null),
  );
  const [cancelling, setCancelling] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  // Persistent failure surface — mirrors Phase 3's failed-card pattern.
  // The 12s toast in the liveJob effect is the immediate signal; this
  // banner is the persistent one for operators who glanced away.
  // Cleared when the operator re-renders (start of generateThisClip)
  // or when a successful version lands (clip.storage_path effect).
  //
  // Seeded from the server (initialLastFailed) so a refresh keeps saying
  // the last render failed. Before, a refresh wiped this and a failed render
  // looked identical to "never tried" and to "still running" — Yonah,
  // 2026-10-04: "how am I to know if I should click it again, or if
  // something is still happening in the background?" jobId is null when the
  // render never started (no job, so no log to link).
  const [lastFailedError, setLastFailedError] = useState<{
    jobId: string | null;
    message: string;
  } | null>(() =>
    initialLastFailed
      ? { jobId: initialLastFailed.jobId, message: initialLastFailed.message }
      : null,
  );

  // Watch the clips-only job we just triggered so we can detect failure
  // and surface it to the operator. useJobStream subscribes to Broadcast
  // channel `job:${liveJobId}` — no WAL/postgres_changes involved.
  const liveEvent = useJobStream(liveJobId);
  // Derive the same shape the downstream effects expect.
  const liveJobStatus = liveEvent?.stage ?? null;
  const liveJobError = liveEvent?.message ?? null;

  // Success path — clip mp4 appeared in storage. Clears the spinner and
  // closes out the live job watch. Also clears any stale failure banner
  // so it doesn't linger next to a successful render.
  //
  // Fires on a CHANGE of storage_path only — never on mount. clip.storage_path
  // is the newest rendered version (the grid overlays versions[0]), so on a
  // RE-render it is already set when the card mounts. Firing on mount wiped
  // the spinner the card had just restored from initialPending: refresh the
  // page during a re-render and the card showed an idle "Re-render" button
  // while the job was still running (Yonah, 2026-10-04).
  const lastStoragePathRef = useRef<string | null>(clip.storage_path);
  useEffect(() => {
    const prev = lastStoragePathRef.current;
    lastStoragePathRef.current = clip.storage_path;
    if (clip.storage_path && clip.storage_path !== prev) {
      setThisRendering(false);
      setLiveJobId(null);
      setRenderStartedAt(null);
      setLastFailedError(null);
    }
  }, [clip.storage_path]);

  // Progressive-landing success path — a NEW version chip appeared in
  // versionsByIndex while this card was rendering. Used by the
  // Phase2-level realtime subscription on in-flight job ids: when
  // Modal writes the clip row for our index, that sub fires
  // router.refresh, the server re-fetches versions, and this effect
  // catches the newcomer. Without this, all 13 cards in a "Generate
  // all" stay spinning until the WHOLE job flips done — Yonah's
  // 2026-06-02 ask: "they wont return at the same time, so they
  // should clear up as they finish."
  //
  // Identified by versions[0].clipId, which is server-authoritative
  // (newest-first ordering in phase-2-data). The ref starts at whatever
  // version was already there on mount; any later transition to a
  // different clipId is "ours" if we were rendering.
  const latestVersion = versions[0] ?? null;
  const latestVersionClipId = latestVersion?.clipId ?? null;
  const lastSeenLatestVersionRef = useRef<string | null>(latestVersionClipId);
  useEffect(() => {
    const prev = lastSeenLatestVersionRef.current;
    // Clear ONLY when a new top version landed AND it came from THIS card's
    // own in-flight render (jobId match). The previous version of this effect
    // cleared on ANY change of versions[0] — which fires mid-stitch and on
    // unrelated refetches, bouncing the card back to a Re-render button before
    // the job finished. The operator saw an idle button, assumed it stopped,
    // clicked again, and a SECOND render fired (Yonah's "it stopped, so I had
    // to click again → two renderings"). Gating on liveJobId scopes the clear
    // to our own output and works for both single re-render and "Generate all"
    // (each card's liveJobId is its pending job; its version carries the same
    // jobId). Completion when no version surfaces is handled by the broadcast
    // 'done' effect below and the job-status poll backstop.
    if (
      latestVersionClipId !== null &&
      latestVersionClipId !== prev &&
      thisRendering &&
      latestVersion?.jobId === liveJobId
    ) {
      setThisRendering(false);
      setLiveJobId(null);
      setRenderStartedAt(null);
      setLastFailedError(null);
    }
    lastSeenLatestVersionRef.current = latestVersionClipId;
  }, [latestVersionClipId, latestVersion, thisRendering, liveJobId]);

  // Live elapsed-time tick — only runs while rendering, so we don't burn
  // setInterval cycles when nothing's in flight.
  useEffect(() => {
    if (!thisRendering) return;
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [thisRendering]);

  // Terminal-state path — clips-only job ended in 'done' or 'failed'.
  // On 'done', router.refresh() so the server re-fetches phase-2-data
  // and the inline player overlay picks up the new storage_path. On
  // 'failed', surface a toast with the first line of error_message
  // and a 'View log' action linking to /jobs/[id] for the traceback.
  useEffect(() => {
    if (!liveJobStatus) return;
    if (liveJobStatus === 'done') {
      setThisRendering(false);
      setLiveJobId(null);
      setRenderStartedAt(null);
      router.refresh();
      return;
    }
    if (liveJobStatus === 'cancelled') {
      setThisRendering(false);
      setLiveJobId(null);
      setRenderStartedAt(null);
      setCancelling(false);
      router.refresh();
      return;
    }
    if (liveJobStatus === 'failed') {
      setThisRendering(false);
      const failedJobId = liveJobId;
      // This effect re-runs while liveJobStatus is still 'failed' — and by
      // then liveJobId has been nulled below. The old code wrote
      // `jobId: failedJobId ?? 'unknown'`, so the SECOND pass overwrote a
      // good id and the banner's "View log" pointed at /jobs/unknown — a
      // 404 (Yonah, 2026-09-22). Bail instead: the failure is already shown.
      if (!failedJobId) return;
      setLiveJobId(null);
      setRenderStartedAt(null);
      const fullMessage = liveJobError ?? 'Job failed without an error message.';
      // Persistent banner — keyed on jobId so a re-render's success clears
      // the right stale failure. Toast still fires for the immediate signal.
      // Toast + banner both run the raw message through humanizeRenderError
      // so Yonah sees "Kie is having a server issue" instead of a Python
      // traceback (2026-05-28 Yonah feedback).
      setLastFailedError({ jobId: failedJobId, message: fullMessage });
      toast.error(`Clip ${clip.index + 1} render failed`, {
        description: humanizeRenderError(fullMessage),
        action: {
          label: 'View log',
          onClick: () => window.open(`/jobs/${failedJobId}`, '_blank'),
        },
        duration: 12000,
      });
    }
  }, [liveJobStatus, liveJobError, liveJobId, clip.index, router]);

  // Backstop for a DROPPED completion broadcast. useJobStream is
  // Broadcast-only (no WAL), and Supabase Broadcast is best-effort — if the
  // single 'done' message is lost, nothing else detects completion and the
  // timer counts forever (Yonah: "it never stops on its own... I always need
  // to refresh to find out the clip is already there"). So while this card is
  // rendering, poll the child job's status and clear on any terminal state.
  // Whichever fires first — the broadcast effect above or this poll — nulls
  // liveJobId, which tears the other down (no double handling). Visibility-
  // gated so a hidden tab generates no traffic (mirrors useRealtimeRows; the
  // WAL audit flagged Realtime IO as the #1 consumer).
  useEffect(() => {
    if (!liveJobId || !thisRendering) return;
    const supabase = createClient();
    const watchedJobId = liveJobId;
    let cancelled = false;
    const poll = async () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const { data } = await supabase
        .from('jobs')
        .select('status, error_message')
        .eq('id', watchedJobId)
        .maybeSingle();
      if (cancelled || !data) return;
      const { status, error_message: errorMessage } = data as {
        status: string;
        error_message: string | null;
      };
      if (status === 'done' || status === 'failed' || status === 'cancelled') {
        setThisRendering(false);
        setLiveJobId(null);
        setRenderStartedAt(null);
        if (status === 'done') {
          router.refresh();
        } else if (status === 'cancelled') {
          setCancelling(false);
        } else {
          // The broadcast that carries the error was lost (or the tab was
          // asleep), so read the reason from the row. Set the banner too: a
          // 12-second toast alone is how a failure went unnoticed.
          const message = errorMessage?.trim() || 'The render stopped without an error message.';
          setLastFailedError({ jobId: watchedJobId, message });
          toast.error(`Clip ${clip.index + 1} render failed`, {
            description: humanizeRenderError(message),
            action: {
              label: 'View log',
              onClick: () => window.open(`/jobs/${watchedJobId}`, '_blank'),
            },
            duration: 12000,
          });
        }
      }
    };
    // Check immediately, then on a timer, then every time the tab comes
    // back. The immediate check closes the window where the job finished
    // between the server render and this effect mounting. The visibility
    // listener is the phone case, and the phone is how Yonah works: the
    // screen locks during a 10-minute render, iOS suspends the page and
    // the websocket with it, and Broadcast has no replay — so the single
    // 'done' message is gone for good. Before this, coming back to the tab
    // meant a spinner for up to another 12s, and he refreshed by hand
    // first, every time ("every render requires me to refresh the page in
    // order to see the updated version", 2026-09-22). Phase 4 has had this
    // exact pattern since the previous round of the same complaint; Phase 2
    // only ever got the interval.
    void poll();
    const id = setInterval(poll, 12000);
    function onVisible() {
      if (document.visibilityState === 'visible') void poll();
    }
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [liveJobId, thisRendering, clip.index, router]);

  // Cancel the in-flight render. The cancelJob action just marks the
  // jobs row as 'cancelled' — Modal keeps running to completion (Modal
  // can't kill a function from outside cleanly), so any cost already
  // spent on Kie is sunk. The realtime listener picks up the status
  // change and clears the spinner. We surface this honestly in the
  // toast so Yonah doesn't expect an instant Modal stop.
  async function cancelThisRender() {
    if (!liveJobId || cancelling) return;
    setCancelling(true);
    const result = await cancelJob(liveJobId);
    if (result.error) {
      setCancelling(false);
      toast.error("Couldn't cancel.", { description: result.error });
      return;
    }
    toast.success('Render dismissed.', {
      description: 'Modal may keep running in the background — any spent credits are sunk.',
      duration: 6000,
    });
  }

  async function generateThisClip() {
    if (thisRendering) return;
    // A re-render is a paid Seedance call. Ask first when this clip already
    // has a version (2026-11-16: an unintended one-tap clip 4 v2). The first
    // render of a clip stays one tap.
    if (shouldConfirmRerender(versions.length)) {
      const estimate = estimateSeedanceCost(
        durationS || clip.duration_s || 15,
        tier.resolution,
        tier.modelTier,
      );
      if (!window.confirm(rerenderConfirmMessage(clip.index, versions.length, estimate))) return;
    }
    // Clear any prior failure banner — the operator is retrying.
    setLastFailedError(null);
    setThisRendering(true);
    setRenderStartedAt(Date.now());
    try {
      const result = await triggerClips(clipPlanId, [clip.index], tier);
      if ('error' in result) {
        setThisRendering(false);
        setRenderStartedAt(null);
        toast.error("Couldn't start clip generation.", { description: result.error });
        return;
      }
      setLiveJobId(result.jobId);
    } catch (e) {
      setThisRendering(false);
      setLiveJobId(null);
      setRenderStartedAt(null);
      setLastFailedError({ jobId: null, message: (e as Error).message });
      toast.error("Couldn't start clip generation.", {
        description: (e as Error).message,
      });
    }
  }

  // Elapsed time + 'taking longer than usual' hint, derived purely from
  // local state — no timer side effects, just maths on the tick.
  const elapsedSec = renderStartedAt ? Math.floor((nowMs - renderStartedAt) / 1000) : 0;
  const elapsedLabel = elapsedSec < 60
    ? `${elapsedSec}s`
    : `${Math.floor(elapsedSec / 60)}m ${String(elapsedSec % 60).padStart(2, '0')}s`;
  const elapsedHint = elapsedSec >= 8 * 60
    ? 'Taking longer than usual — Kie may be queued. Your render keeps going regardless; refresh anytime to check.'
    : null;

  // Duration state — local for the number input, persisted on blur/change.
  const [durationS, setDurationS] = useState<number>(clip.duration_s ?? 10);

  const voDraftKey = `plan.${parshaSlug}.${clip.id}.voiceover`;
  const scDraftKey = `plan.${parshaSlug}.${clip.id}.scene`;
  const [voTxt, setVoTxt, clearVoDraft] = useLocalStorageDraft(
    voDraftKey,
    clip.voiceover,
  );
  const [scTxt, setScTxt, clearScDraft] = useLocalStorageDraft(
    scDraftKey,
    clip.visual_prompt,
  );

  const voSave = useOptimisticSave<string>({
    current: voTxt,
    save: async (next) => {
      // updateClipText returns {ok}|{error}; useOptimisticSave catches
      // throws to surface a toast and revert local state, so we
      // translate the error branch into a throw. Empty/whitespace text
      // is silently accepted by updateClipText (see its module
      // docstring) — no toast spam during clear-and-retype.
      const r = await updateClipText({ clipId: clip.id, voiceover: next });
      if ('error' in r) throw new Error(r.error);
    },
    onSuccess: clearVoDraft,
    errorMessage: "Couldn't save voiceover.",
    stashKey: voDraftKey,
  });

  const scSave = useOptimisticSave<string>({
    current: scTxt,
    save: async (next) => {
      const r = await updateClipText({ clipId: clip.id, visualPrompt: next });
      if ('error' in r) throw new Error(r.error);
    },
    onSuccess: clearScDraft,
    errorMessage: "Couldn't save scene direction.",
    stashKey: scDraftKey,
  });

  const fb = analyzeClip(voTxt, durationS);
  const currentMove = moves.find((m) => m.slug === motionSlug) ?? null;

  async function pickMotion(slug: string | null) {
    const prev = motionSlug;
    setMotionSlug(slug); // optimistic
    const result = await savePlanClipMotion(clip.id, slug, parshaSlug);
    if (!result.ok) {
      setMotionSlug(prev); // revert
      toast.error("Couldn't save the move.", { description: result.error });
    }
  }

  const addRef = useCallback(
    async (path: string) => {
      const next = [...refPaths, path].slice(0, MAX_REF_IMAGES);
      const prev = refPaths;
      setRefPaths(next); // optimistic
      const result = await savePlanClipRefs(clip.id, next, parshaSlug);
      if (!result.ok) {
        setRefPaths(prev);
        toast.error("Couldn't save reference images.", { description: result.error });
      }
    },
    [clip.id, parshaSlug, refPaths],
  );

  const removeRef = useCallback(
    async (path: string) => {
      const next = refPaths.filter((p) => p !== path);
      const prev = refPaths;
      setRefPaths(next); // optimistic
      // Pass null when empty so auto-select kicks back in.
      const result = await savePlanClipRefs(clip.id, next.length > 0 ? next : null, parshaSlug);
      if (!result.ok) {
        setRefPaths(prev);
        toast.error("Couldn't save reference images.", { description: result.error });
      }
    },
    [clip.id, parshaSlug, refPaths],
  );

  async function saveDuration(val: number) {
    const clamped = Math.max(DURATION_MIN, Math.min(DURATION_MAX, val));
    setDurationS(clamped);
    try {
      const r = await updateClipText({ clipId: clip.id, durationS: clamped });
      if ('error' in r) {
        toast.error("Couldn't save duration.", { description: r.error });
      }
    } catch (e) {
      toast.error("Couldn't save duration.", { description: (e as Error).message });
    }
  }

  async function confirmRemove() {
    setRemoving(true);
    setRemoveSheetOpen(false);
    try {
      const result = await removePlanClip(clip.id, parshaSlug);
      if (!result.ok) {
        toast.error("Couldn't remove clip.", { description: result.error });
      }
      // On success the realtime subscription removes this card automatically.
    } catch (e) {
      toast.error("Couldn't remove clip.", { description: (e as Error).message });
    } finally {
      setRemoving(false);
    }
  }

  async function handleBreakChain() {
    if (breakingChain) return;
    setBreakingChain(true);
    const next = !chainBroken;
    const prev = chainBroken;
    setChainBroken(next); // optimistic
    const result = await breakClipChain(clip.id, next, parshaSlug);
    if (!result.ok) {
      setChainBroken(prev);
      toast.error("Couldn't update chain setting.", { description: result.error });
    }
    setBreakingChain(false);
  }

  // Ref image section: is chaining active?
  // Chaining is active when: NOT chainBroken AND this is not clip 0
  // (clip 0 can't be chained — there's no previous clip).
  // We approximate: show the banner when clip.index > 0 && !chainBroken
  // because the actual chaining decision also depends on setting_id
  // (which we don't know client-side). The banner is informational;
  // the worst case is an unnecessary banner on clip 1 if setting differs.
  const chainedBannerVisible = clip.index > 0 && !chainBroken;

  const refCount = refPaths.length;
  const refSlotsFull = refCount >= MAX_REF_IMAGES;

  return (
    <div
      style={{
        border: '1px solid var(--ink-100)',
        borderRadius: 12,
        padding: '16px 16px 14px',
        marginBottom: 14,
        background: 'white',
        opacity: removing ? 0.5 : 1,
        transition: 'opacity 0.2s',
      }}
    >
      {/* Compact header: clip label + duration + remove */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          marginBottom: 10,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span
            style={{
              fontFamily: 'var(--ff-body)',
              fontSize: 10.5,
              letterSpacing: '0.14em',
              textTransform: 'uppercase',
              color: 'var(--cedar-600)',
              fontWeight: 600,
            }}
          >
            Clip {clip.index + 1}
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 3 }}>
            <input
              id={`dur-${clip.id}`}
              type="number"
              min={DURATION_MIN}
              max={DURATION_MAX}
              step={1}
              value={durationS}
              aria-label={`Clip ${clip.index + 1} duration in seconds`}
              onChange={(e) => setDurationS(Number(e.target.value))}
              onBlur={(e) => saveDuration(Number(e.target.value))}
              style={{
                width: 40,
                height: 26,
                fontSize: 13,
                textAlign: 'center',
                border: '1px solid var(--ink-100)',
                borderRadius: 5,
                background: 'white',
                padding: '2px 4px',
                boxSizing: 'border-box',
              }}
            />
            <span style={{ fontSize: 11, color: 'var(--ink-500)' }}>s</span>
          </div>
        </div>
        <button
          type="button"
          onClick={() => setRemoveSheetOpen(true)}
          disabled={removing}
          aria-label="Remove this clip"
          style={{
            width: 32,
            height: 32,
            padding: 0,
            fontSize: 18,
            lineHeight: 1,
            background: 'transparent',
            color: 'var(--ink-500)',
            border: 'none',
            borderRadius: 6,
            cursor: 'pointer',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          ×
        </button>
      </div>

      {/* Voiceover — primary surface, no label, auto-grows */}
      <textarea
        value={voTxt}
        ref={(el) => { if (el) autoSize(el); }}
        onChange={(e) => {
          autoSize(e.currentTarget);
          setVoTxt(e.target.value);
          voSave.update(e.target.value);
        }}
        placeholder="Voiceover…"
        style={{
          width: '100%',
          minHeight: 110,
          padding: '14px 16px',
          fontSize: 16,
          lineHeight: 1.55,
          border: '1px solid var(--ink-100)',
          borderRadius: 10,
          background: 'var(--linen-50)',
          fontFamily: 'var(--ff-reading, var(--ff-body))',
          color: 'var(--ink-900)',
          resize: 'none',
          overflow: 'hidden',
          boxSizing: 'border-box',
          outline: 'none',
        }}
      />
      <div
        style={{
          fontSize: 11.5,
          color: 'var(--ink-500)',
          marginTop: 6,
          display: 'flex',
          gap: 6,
          alignItems: 'center',
          fontVariantNumeric: 'tabular-nums',
        }}
      >
        <span>{fb.words} words</span>
        <span style={{ opacity: 0.5 }}>·</span>
        <span>{fb.wps.toFixed(1)} wps</span>
        {fb.warning === 'tight' ? (
          <span style={{ color: 'var(--tassel)', marginLeft: 2 }} title="Voiceover is longer than the 15s Seedance cap can speak cleanly. Wording was kept verbatim — trim this clip or accept rushed TTS.">
            ⚠ over 15s budget — trim to fit
          </span>
        ) : (
          <span style={{ color: 'var(--jade)', marginLeft: 2 }}>✓</span>
        )}
      </div>

      {/* Compact action chip row */}
      <div
        style={{
          display: 'flex',
          gap: 6,
          marginTop: 14,
          flexWrap: 'wrap',
        }}
      >
        <Chip
          active={sceneExpanded}
          onClick={() => setSceneExpanded((s) => !s)}
          ariaExpanded={sceneExpanded}
        >
          <span style={{ display: 'inline-block', width: 10, transform: sceneExpanded ? 'rotate(90deg)' : 'none', transition: 'transform var(--trans)' }}>▸</span>
          {' '}Scene direction
        </Chip>
        <Chip
          filled={!!currentMove}
          onClick={() => setMotionPickerOpen(true)}
        >
          {currentMove ? `🥋 ${currentMove.english}` : '+ Move'}
        </Chip>
        <Chip
          filled={refPaths.length > 0}
          onClick={() => setRefPickerOpen(true)}
        >
          {refPaths.length > 0
            ? `📷 ${refPaths.length} ref${refPaths.length === 1 ? '' : 's'}`
            : '+ Refs'}
        </Chip>
      </div>

      {/* Inline expansion: scene direction */}
      {sceneExpanded && (
        <div style={{ marginTop: 10 }}>
          <textarea
            value={scTxt}
            ref={(el) => { if (el) autoSize(el); }}
            onChange={(e) => {
              autoSize(e.currentTarget);
              setScTxt(e.target.value);
              scSave.update(e.target.value);
            }}
            placeholder="Describe the visual scene…"
            style={{
              width: '100%',
              minHeight: 90,
              padding: '12px 14px',
              fontSize: 16,
              lineHeight: 1.55,
              border: '1px solid var(--ink-100)',
              borderRadius: 10,
              background: 'var(--linen-50)',
              fontFamily: 'var(--ff-reading, var(--ff-body))',
              color: 'var(--ink-900)',
              resize: 'none',
              overflow: 'hidden',
              boxSizing: 'border-box',
              outline: 'none',
            }}
          />
        </div>
      )}

      {/* Chain-broken note — only visible when relevant, kept compact */}
      {chainedBannerVisible && (
        <div style={{ marginTop: 10, fontSize: 11.5, color: 'var(--ink-500)', lineHeight: 1.5 }}>
          Chained from previous clip&apos;s last frame; refs ignored.{' '}
          <button
            type="button"
            onClick={handleBreakChain}
            disabled={breakingChain}
            style={{
              background: 'none',
              border: 'none',
              padding: 0,
              color: 'var(--navy-700)',
              textDecoration: 'underline',
              fontSize: 11.5,
              cursor: breakingChain ? 'wait' : 'pointer',
            }}
          >
            {breakingChain ? 'Updating…' : 'Break chain'}
          </button>
        </div>
      )}
      {chainBroken && clip.index > 0 && (
        <div style={{ marginTop: 10, fontSize: 11.5, color: 'var(--ink-500)', lineHeight: 1.5 }}>
          Chain broken — refs active.{' '}
          <button
            type="button"
            onClick={handleBreakChain}
            disabled={breakingChain}
            style={{
              background: 'none',
              border: 'none',
              padding: 0,
              color: 'var(--ink-500)',
              textDecoration: 'underline',
              fontSize: 11.5,
              cursor: breakingChain ? 'wait' : 'pointer',
            }}
          >
            {breakingChain ? 'Updating…' : 'Restore chain'}
          </button>
        </div>
      )}

      {/* Inline mini-player + version chips + Re-render — visible once
          this clip has at least one rendered version. The editors stay
          live; the operator edits, taps Re-render, watches the new
          version in the same player. Chips below the player let them
          flip between past versions if a re-render came out worse.
          Each re-render lands as a new chip on the left (newest first);
          their pick is persisted in localStorage. */}
      {selectedVersion && (
        <div style={{ marginTop: 14 }}>
          <div
            style={{
              position: 'relative',
              width: '100%',
              maxWidth: 240,
              aspectRatio: '9 / 16',
              borderRadius: 10,
              overflow: 'hidden',
              background: 'var(--ink-900)',
              margin: '0 auto 12px',
            }}
          >
            {/* keyed on the selected version's clip id so flipping
                between versions remounts the <video> with the new src
                instead of continuing to show the prior mp4 in buffer. */}
            <video
              key={selectedVersion.clipId}
              src={publicVideoUrl(selectedVersion.storagePath)}
              controls
              playsInline
              preload="metadata"
              style={{ width: '100%', height: '100%', display: 'block' }}
            />
          </div>

          {/* Version chips — only render the bar when 2+ versions exist.
              Reading order: v1 on the left (oldest), v{N} on the right
              (newest). The server passes versions newest-first, so we
              walk in reverse for display. */}
          {versions.length > 1 && (
            <div
              style={{
                display: 'flex',
                gap: 6,
                flexWrap: 'wrap',
                justifyContent: 'center',
                marginBottom: 10,
              }}
            >
              {versions
                .slice()
                .reverse()
                .map((v, displayIdx) => {
                  // displayIdx 0 is now OLDEST. v1 = first rendered.
                  const versionNumber = displayIdx + 1;
                  const isSelected = v.clipId === selectedClipId;
                  const tierLabel =
                    v.resolution && v.modelTier
                      ? `${v.resolution} ${v.modelTier === 'standard' ? 'Standard' : 'Fast'}`
                      : null;
                  return (
                    <button
                      key={v.clipId}
                      type="button"
                      onClick={() => pickVersion(v.clipId)}
                      aria-pressed={isSelected}
                      title={tierLabel ? `v${versionNumber} · ${tierLabel}` : `v${versionNumber}`}
                      style={{
                        minHeight: 32,
                        padding: '5px 12px',
                        fontSize: 12.5,
                        fontWeight: 500,
                        borderRadius: 999,
                        cursor: 'pointer',
                        background: isSelected ? 'var(--navy-700)' : 'white',
                        color: isSelected ? 'var(--linen-50)' : 'var(--ink-700)',
                        border: `1px solid ${isSelected ? 'var(--navy-700)' : 'var(--ink-200)'}`,
                        fontVariantNumeric: 'tabular-nums',
                      }}
                    >
                      v{versionNumber}
                    </button>
                  );
                })}
            </div>
          )}

          {/* Tier label under the chip row, soft secondary */}
          {selectedVersion && (
            <div
              style={{
                textAlign: 'center',
                marginBottom: 12,
                fontSize: 11,
                color: 'var(--ink-500)',
                fontFamily: 'var(--ff-display)',
                fontStyle: 'italic',
              }}
            >
              {selectedVersion.resolution && selectedVersion.modelTier
                ? `${selectedVersion.resolution} ${selectedVersion.modelTier === 'standard' ? 'Standard' : 'Fast'}`
                : 'rendered'}
              {!isOnLatest && versions.length > 1 && (
                <>
                  {' · '}
                  <button
                    type="button"
                    onClick={() => pickVersion(versions[0].clipId)}
                    style={{
                      background: 'none',
                      border: 'none',
                      padding: 0,
                      color: 'var(--navy-700)',
                      fontStyle: 'italic',
                      textDecoration: 'underline',
                      cursor: 'pointer',
                      fontSize: 11,
                    }}
                  >
                    jump to newest
                  </button>
                </>
              )}
            </div>
          )}
          {/* The direction THIS version was rendered from (its own clips
              row), read-only. Keyed on the version so the "Copied" state
              resets when the operator flips chips. The editable direction
              above is the next render's, not this one's. */}
          {selectedVersion && (
            <VersionDirection
              key={selectedVersion.clipId}
              label={`v${versionNumberOf(versions, selectedVersion.clipId) ?? 1} direction`}
              text={selectedVersion.visualPrompt}
            />
          )}
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button
              type="button"
              onClick={generateThisClip}
              disabled={thisRendering}
              aria-busy={thisRendering}
              style={{
                minHeight: 40,
                fontSize: 13,
                fontWeight: 500,
                padding: '8px 14px',
                borderRadius: 8,
                background: 'white',
                color: thisRendering ? 'var(--ink-500)' : 'var(--navy-700)',
                border: '1px solid var(--navy-700)',
                cursor: thisRendering ? 'wait' : 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 8,
              }}
            >
              {thisRendering ? (
                <>
                  <span
                    aria-hidden="true"
                    style={{
                      width: 12,
                      height: 12,
                      borderRadius: '50%',
                      border: '2px solid var(--ink-200)',
                      borderTopColor: 'var(--navy-700)',
                      animation: 'spin 0.9s linear infinite',
                      display: 'inline-block',
                    }}
                  />
                  Re-rendering… {elapsedLabel}
                </>
              ) : (
                <>↻ Re-render</>
              )}
            </button>
            <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
          </div>
          {thisRendering && liveJobId && (
            <div style={{ marginTop: 6, textAlign: 'right' }}>
              <button
                type="button"
                onClick={cancelThisRender}
                disabled={cancelling}
                style={{
                  background: 'none',
                  border: 'none',
                  padding: '4px 0',
                  fontSize: 11.5,
                  color: 'var(--ink-500)',
                  textDecoration: 'underline',
                  fontFamily: 'var(--ff-display)',
                  fontStyle: 'italic',
                  cursor: cancelling ? 'wait' : 'pointer',
                }}
              >
                {cancelling ? 'Cancelling…' : 'Cancel render'}
              </button>
            </div>
          )}
          {thisRendering && elapsedHint && (
            <div
              style={{
                marginTop: 8,
                fontSize: 11.5,
                color: 'var(--ink-500)',
                fontFamily: 'var(--ff-display)',
                fontStyle: 'italic',
                lineHeight: 1.5,
                textAlign: 'right',
              }}
            >
              {elapsedHint}
            </div>
          )}
        </div>
      )}

      {/* First-generation button — outlined / secondary so it doesn't compete
          with the sticky bottom "Generate all". Only shown when no render
          exists yet. Gated by prevRendered: clip N's button is disabled
          until clip N-1 has a rendered mp4, so scene-group chaining (clip
          N's first frame = clip N-1's last frame) is never broken by
          out-of-order generation. */}
      {/* Shown on RE-renders too. It used to require !clip.storage_path,
          and clip.storage_path is the newest existing version — so a failed
          re-render (the clip already had one) never showed a banner at all,
          only a 12-second toast. */}
      {lastFailedError && !thisRendering && (
        <div
          role="alert"
          style={{
            marginTop: 14,
            padding: '10px 12px',
            background: 'rgba(207, 109, 81, 0.08)',
            border: '1px solid var(--tassel)',
            borderRadius: 6,
            fontSize: 12.5,
            color: 'var(--ink-700)',
            lineHeight: 1.5,
            display: 'flex',
            alignItems: 'flex-start',
            gap: 8,
          }}
        >
          <span aria-hidden="true" style={{ color: 'var(--tassel)', fontWeight: 700, flexShrink: 0 }}>!</span>
          <span>
            {/* State only what's certain. The spinner is the "still
                running" signal; this banner means the attempt ended. It must
                not claim "nothing is running" for a poll timeout — the
                humanized message rightly says Kie may still finish it. */}
            <strong style={{ color: 'var(--ink-900)' }}>
              {lastFailedError.jobId === null
                ? 'Couldn’t start the render — nothing was sent.'
                : clip.storage_path
                  ? 'Last re-render failed — still showing the previous version.'
                  : 'Last render failed.'}
            </strong>{' '}
            {humanizeRenderError(lastFailedError.message)}{' '}
            {lastFailedError.jobId && (
              <a
                href={`/jobs/${lastFailedError.jobId}`}
                target="_blank"
                rel="noopener"
                style={{ color: 'var(--navy-700)', textDecoration: 'underline' }}
              >
                View log →
              </a>
            )}
          </span>
        </div>
      )}
      {!clip.storage_path && (
        <div
          style={{
            marginTop: 14,
            display: 'flex',
            justifyContent: 'flex-end',
            alignItems: 'center',
            gap: 12,
            flexWrap: 'wrap',
          }}
        >
          {!prevRendered && !thisRendering && (
            <span
              style={{
                fontSize: 11.5,
                color: 'var(--ink-500)',
                fontFamily: 'var(--ff-display)',
                fontStyle: 'italic',
              }}
            >
              Generate clip {prevIndex !== null ? prevIndex + 1 : ''} first
            </span>
          )}
          {prevRendered && !thisRendering && (
            <span
              style={{
                fontSize: 11.5,
                color: 'var(--ink-500)',
                fontFamily: 'var(--ff-display)',
                fontStyle: 'italic',
              }}
            >
              Clips usually take 4–7 minutes.
            </span>
          )}
          <button
            type="button"
            onClick={generateThisClip}
            disabled={thisRendering || !prevRendered}
            aria-busy={thisRendering}
            title={!prevRendered ? `Render clip ${prevIndex !== null ? prevIndex + 1 : ''} first to keep scene continuity` : undefined}
            style={{
              minHeight: 40,
              fontSize: 13,
              fontWeight: 500,
              padding: '8px 14px',
              borderRadius: 8,
              background: 'white',
              color: thisRendering || !prevRendered ? 'var(--ink-300)' : 'var(--navy-700)',
              border: `1px solid ${thisRendering || !prevRendered ? 'var(--ink-200)' : 'var(--navy-700)'}`,
              cursor: thisRendering ? 'wait' : !prevRendered ? 'not-allowed' : 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 8,
            }}
          >
            {thisRendering ? (
              <>
                <span
                  aria-hidden="true"
                  style={{
                    width: 12,
                    height: 12,
                    borderRadius: '50%',
                    border: '2px solid var(--ink-200)',
                    borderTopColor: 'var(--navy-700)',
                    animation: 'spin 0.9s linear infinite',
                    display: 'inline-block',
                  }}
                />
                Rendering this clip… {elapsedLabel}
              </>
            ) : (
              <>▶ Generate this clip</>
            )}
          </button>
          <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
        </div>
      )}
      {!clip.storage_path && thisRendering && liveJobId && (
        <div style={{ marginTop: 6, textAlign: 'right' }}>
          <button
            type="button"
            onClick={cancelThisRender}
            disabled={cancelling}
            style={{
              background: 'none',
              border: 'none',
              padding: '4px 0',
              fontSize: 11.5,
              color: 'var(--ink-500)',
              textDecoration: 'underline',
              fontFamily: 'var(--ff-display)',
              fontStyle: 'italic',
              cursor: cancelling ? 'wait' : 'pointer',
            }}
          >
            {cancelling ? 'Cancelling…' : 'Cancel render'}
          </button>
        </div>
      )}
      {thisRendering && elapsedHint && (
        <div
          style={{
            marginTop: 8,
            fontSize: 11.5,
            color: 'var(--ink-500)',
            fontFamily: 'var(--ff-display)',
            fontStyle: 'italic',
            lineHeight: 1.5,
            textAlign: 'right',
          }}
        >
          {elapsedHint}
        </div>
      )}
      {/* Bottom sheets — rendered via portal, hidden when closed */}
      <MotionPickerSheet
        open={motionPickerOpen}
        onOpenChange={setMotionPickerOpen}
        moves={moves}
        currentSlug={motionSlug}
        onPick={pickMotion}
      />
      <ReferenceImagePickerSheet
        open={refPickerOpen}
        onOpenChange={setRefPickerOpen}
        library={refImageLibrary}
        selected={refPaths}
        onAdd={addRef}
        onRemove={removeRef}
      />
      <BottomSheet
        open={removeSheetOpen}
        onOpenChange={setRemoveSheetOpen}
        title={`Remove Clip ${clip.index + 1}?`}
        primaryAction={{
          label: 'Remove clip',
          onClick: confirmRemove,
          destructive: true,
        }}
        secondaryAction={{
          label: 'Cancel',
          onClick: () => setRemoveSheetOpen(false),
        }}
      >
        Any rendered clip mp4 is also deleted. This can&apos;t be undone.
      </BottomSheet>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Auto-resize a textarea to fit its content. Called on mount via ref
 * callback and on every change. Sets height to scrollHeight after
 * resetting to 'auto' so it can both grow and shrink as text changes.
 */
function autoSize(el: HTMLTextAreaElement) {
  el.style.height = 'auto';
  el.style.height = `${el.scrollHeight}px`;
}

/**
 * Read-only scene direction of one rendered version, with a Copy button so
 * the operator can paste an older version's wording back into the editable
 * direction. Null text = the row stored no direction.
 */
function VersionDirection({ label, text }: { label: string; text: string | null }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error('Could not copy. Long-press the text to copy it.');
    }
  }

  return (
    <div
      style={{
        marginBottom: 12,
        padding: '10px 12px',
        border: '1px solid var(--ink-100)',
        borderRadius: 10,
        background: 'var(--linen-100)',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 6 }}>
        <span style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--ink-500)' }}>{label}</span>
        {text && (
          <button
            type="button"
            onClick={copy}
            style={{
              minHeight: 32,
              padding: '4px 12px',
              fontSize: 12,
              fontWeight: 500,
              borderRadius: 999,
              border: '1px solid var(--ink-200)',
              background: 'white',
              color: 'var(--ink-700)',
              cursor: 'pointer',
            }}
          >
            {copied ? 'Copied' : 'Copy'}
          </button>
        )}
      </div>
      <p
        style={{
          margin: 0,
          fontSize: 14,
          lineHeight: 1.55,
          color: text ? 'var(--ink-900)' : 'var(--ink-500)',
          fontStyle: text ? 'normal' : 'italic',
          fontFamily: 'var(--ff-reading, var(--ff-body))',
          whiteSpace: 'pre-wrap',
          userSelect: 'text',
        }}
      >
        {text ?? 'No scene direction was saved with this version.'}
      </p>
    </div>
  );
}

/**
 * Compact pill button used for the per-card action row (Scene direction,
 * Move, Refs). White when empty, linen-tinted when active/filled. Active
 * = section currently expanded; filled = has a value attached.
 */
function Chip({
  children,
  active,
  filled,
  onClick,
  ariaExpanded,
}: {
  children: React.ReactNode;
  active?: boolean;
  filled?: boolean;
  onClick: () => void;
  ariaExpanded?: boolean;
}) {
  const tinted = active || filled;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-expanded={ariaExpanded}
      style={{
        minHeight: 32,
        padding: '6px 12px',
        fontSize: 12.5,
        fontWeight: 500,
        fontFamily: 'var(--ff-body)',
        background: tinted ? 'var(--linen-100)' : 'white',
        color: tinted ? 'var(--ink-900)' : 'var(--ink-700)',
        border: `1px solid ${tinted ? 'var(--ink-200)' : 'var(--ink-100)'}`,
        borderRadius: 999,
        cursor: 'pointer',
        whiteSpace: 'nowrap',
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        transition: 'all var(--trans)',
      }}
    >
      {children}
    </button>
  );
}
