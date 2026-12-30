// dashboard/src/app/videos/[slug]/_components/phase-4-stitched-connected.tsx
//
// Thin client wrapper supplying onAdvance / onBack to Phase4Stitched.

'use client';
import { useRouter } from 'next/navigation';
import { Phase4Stitched } from './phase-4-stitched';
import type { CaptionCheckReport, CutType } from '../_data/phase-4-data';

interface Props {
  parshaSlug: string;
  videoId: string;
  videoMp4Path: string | null;
  thumbPath: string | null;
  composeJobId: string | null;
  composeJobStatus: string | null;
  composeJobError: string | null;
  mediaVersion: string | null;
  captionsVttDataUrl: string | null;
  clipBoundariesS: number[];
  totalDurationS: number;
  autoCutTypes: CutType[];
  cutOverrides: Record<string, CutType>;
  hookText: string;
  captionOverride: string;
  burnOnScreenText: boolean;
  captionCheck?: CaptionCheckReport | null;
  /** Re-stitch will overwrite the published file immediately. */
  editingLive?: boolean;
}

export function Phase4StitchedConnected({ parshaSlug, editingLive, ...rest }: Props) {
  const router = useRouter();

  function handleAdvance() {
    // Phase 5 is a draft-only posting surface. When editing the live
    // video, the live page already has the posting cards — go there
    // instead of a Phase 5 that has no live-at-rest support.
    router.push(editingLive ? `/videos/${parshaSlug}` : `/videos/${parshaSlug}?phase=5`);
    router.refresh();
  }

  function handleBack() {
    // Phase 3 used to be a slimmer post-stitch iteration surface
    // (motion picker + version flip + re-render only). Operators
    // expect the SAME editor they used pre-stitch (voiceover, scene
    // direction, refs, motion, versions) — splitting them into two
    // surfaces wasn't serving a real workflow (Yonah 2026-06-01).
    // "Back to clips" now lands on Phase 2, the full editor.
    // Keep ?edit=live so a return from the live stitch editor still
    // opens this video's plan, not a new draft.
    const edit = editingLive ? '&edit=live' : '';
    router.push(`/videos/${parshaSlug}?phase=2${edit}`);
    router.refresh();
  }

  return (
    <Phase4Stitched
      {...rest}
      editingLive={editingLive}
      onAdvance={handleAdvance}
      onBack={handleBack}
    />
  );
}
