// dashboard/src/app/videos/[slug]/_components/phase-2-plan-review-connected.tsx
//
// Thin client wrapper that supplies the onAdvance / onBack callbacks to
// Phase2PlanReview. Uses ?phase=N URL params so navigation actually
// moves the user; bare reload kept them stuck on the natural state
// phase derived from the data.

'use client';
import { useRouter } from 'next/navigation';
import type { TaiChiMove } from '@/lib/tai-chi-moves';
import type { Resolution, ModelTier } from '@/lib/seedance-pricing';
import type { RefImage } from './_shared/reference-image-picker-sheet';
import type { ClipVersion, PendingRender } from '../_data/phase-2-data';
import type { LastFailedRender } from '@/lib/render-outcome';
import { Phase2PlanReview } from './phase-2-plan-review';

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
  jobId: string;
  clipPlanId: string;
  initialClips: Clip[];
  initialVersionsByIndex: Record<number, ClipVersion[]>;
  initialPendingByIndex: Record<number, PendingRender>;
  initialLastFailedByIndex: Record<number, LastFailedRender>;
  initialResolution: Resolution;
  initialModelTier: ModelTier;
  moves: TaiChiMove[];
  refImageLibrary: RefImage[];
  /** Live page "Edit clips": Stitch video starts a new unpublished compose, so drop edit=live. The on-screen-text link stays on the published file. */
  editingLive?: boolean;
}

export function Phase2PlanReviewConnected({ editingLive, ...props }: Props) {
  const router = useRouter();

  // Phase 2 ALWAYS advances to Phase 4 (the stitched-video viewer).
  // When all clips are rendered, Phase 2's bottom CTA fires composeVideo
  // first, then calls this to navigate; the new compose job is freshly
  // queued and Phase 4's realtime sub picks up the mp4_path when Modal
  // finishes.
  //
  // Do not carry ?edit=live here. composeVideo creates a NEW unpublished
  // compose row. If we kept edit=live, Phase 4 would open the already-
  // published file and hide (or worse, overwrite) the stitch just started.
  function handleAdvance() {
    router.push(`/videos/${props.parshaSlug}?phase=4`);
  }

  function handleBack() {
    router.push(`/videos/${props.parshaSlug}?phase=1`);
  }

  function handleEditLiveText() {
    router.push(`/videos/${props.parshaSlug}?phase=4&edit=live`);
  }

  return (
    <Phase2PlanReview
      {...props}
      refImageLibrary={props.refImageLibrary}
      onAdvance={handleAdvance}
      onBack={handleBack}
      onEditLiveText={editingLive ? handleEditLiveText : undefined}
    />
  );
}
