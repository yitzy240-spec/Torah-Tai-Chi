// dashboard/src/app/videos/[slug]/_components/phase-4-stitched.tsx
//
// Phase 4: Stitched video. Full-bleed 9:16 video player with captions
// track (VTT data URL built from clip plan via buildClipPayload) and
// scrub markers at each clip boundary.
//
// Per spec §4 Phase 4. Mockup: 12-post-regen-view.html option A.

'use client';
import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { publicVideoUrl } from '@/lib/storage-url';
import { parseVttDataUrl } from '@/lib/vtt-cues';
import { useJobStream } from '@/hooks/use-job-stream';
import { isTerminalStage } from '@/lib/job-event-types';
import { humanizeRenderError } from '@/lib/humanize-render-error';
import { TransitionsControl } from './transitions-control';
import { OnScreenTextControl } from './on-screen-text-control';
import type { CaptionCheckReport, CutType } from '../_data/phase-4-data';

interface Props {
  videoId: string;
  videoMp4Path: string | null;
  thumbPath: string | null;
  composeJobId: string | null;
  composeJobStatus: string | null;
  composeJobError: string | null;
  /** compose job completed_at; changes on every re-stitch. */
  mediaVersion: string | null;
  captionsVttDataUrl: string | null;
  /** Cumulative start-of-clip offsets in seconds, e.g. [0, 9, 19, 28] */
  clipBoundariesS: number[];
  totalDurationS: number;
  autoCutTypes: CutType[];
  cutOverrides: Record<string, CutType>;
  hookText: string;
  captionOverride: string;
  burnOnScreenText: boolean;
  captionCheck?: CaptionCheckReport | null;
  onAdvance: () => void;
  onBack: () => void;
  /** Operator is editing the published video; re-stitch updates the live file. */
  editingLive?: boolean;
}

/**
 * Attach the clip-voiceover captions as an in-page text track, OFF by
 * default. The cues are the raw per-clip voiceover, which includes phonetic
 * spellings ("tai chi", "Sha-BAHT") that must not show by default (Yonah
 * 2026-07-07); the native CC button still lets a viewer opt in. Idempotent
 * per element (the <video> remounts on every URL change via key).
 */
function addCaptionCues(video: HTMLVideoElement, dataUrl: string | null) {
  if (!dataUrl || video.dataset.captionsAdded === '1') return;
  if (typeof video.addTextTrack !== 'function' || typeof VTTCue === 'undefined') return;
  const cues = parseVttDataUrl(dataUrl);
  if (cues.length === 0) return;
  try {
    const track = video.addTextTrack('captions', 'English', 'en');
    for (const c of cues) track.addCue(new VTTCue(c.start, c.end, c.text));
    track.mode = 'disabled';
    video.dataset.captionsAdded = '1';
  } catch {
    // Captions are optional; never let them break playback.
  }
}

export function Phase4Stitched({
  videoId,
  videoMp4Path,
  thumbPath,
  composeJobId,
  composeJobStatus,
  composeJobError,
  mediaVersion,
  captionsVttDataUrl,
  clipBoundariesS,
  totalDurationS,
  autoCutTypes,
  cutOverrides,
  hookText,
  captionOverride,
  burnOnScreenText,
  captionCheck,
  onAdvance,
  onBack,
  editingLive,
}: Props) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const router = useRouter();
  // Re-stitch (transitions / on-screen text) runs the SAME compose job in
  // place. Bumping streamGen on re-stitch start drops the previous stitch's
  // terminal event and re-subscribes — otherwise the stale 'done' cleared the
  // spinner instantly, the old file reloaded, and the real re-stitch 'done'
  // was never heard (the channel closes on a terminal event).
  const [streamGen, setStreamGen] = useState(0);
  const liveEvent = useJobStream(composeJobId, streamGen);

  // The mp4 storage path is deterministic, so bump a client cache-buster on
  // each re-stitch completion to force the <video> to re-fetch the
  // overwritten file. A timestamp (not a 1,2,3 counter) so the token stays
  // unique even when the refreshed compose completed_at is still null.
  const [restitching, setRestitching] = useState(false);
  const [cacheBust, setCacheBust] = useState(0);
  function startRestitch() {
    setStreamGen((g) => g + 1);
    setRestitching(true);
  }

  const effectiveMp4 = liveEvent?.videoPath ?? videoMp4Path;
  const effectiveThumb = thumbPath; // thumb refreshes via router.refresh on done — see useEffect below

  // Failure/cancel state comes from EITHER the realtime event OR the jobs
  // row read server-side. The DB is the backstop: on 2026-07-27 (Eikev)
  // compose crashed before broadcasting 'failed', and with only the event
  // path the operator sat on "Stitching…" through refreshes all night while
  // jobs.status already said failed. The 20s poll below re-reads server
  // props, so the DB status also self-heals a dropped broadcast.
  const dbFailed = !videoMp4Path && composeJobStatus === 'failed';
  const dbCancelled = !videoMp4Path && composeJobStatus === 'cancelled';
  const composeFailed = liveEvent?.stage === 'failed' || dbFailed;
  const composeCancelled = liveEvent?.stage === 'cancelled' || dbCancelled;
  const composeError = liveEvent?.stage === 'failed'
    ? (liveEvent?.message ?? composeJobError)
    : (composeJobError ?? liveEvent?.message ?? null);

  // When the pipeline reaches a terminal stage, ask the server for a fresh
  // render so we pick up thumb_path (and any other fields not on the event)
  // that Modal wrote to the videos row alongside the mp4. If a re-stitch was
  // in flight, clear it and bust the cache so the new cut timings show.
  useEffect(() => {
    if (liveEvent && isTerminalStage(liveEvent.stage)) {
      if (restitching) {
        setRestitching(false);
        setCacheBust(Date.now());
      }
      router.refresh();
    }
  }, [liveEvent, router, restitching]);

  // Backstop: never let the re-stitch spinner hang forever if the realtime
  // stream misses the terminal event (see MEMORY feedback_realtime_listeners
  // _need_both_terminal_states). Give it 3 min, then refresh + recover.
  useEffect(() => {
    if (!restitching) return;
    const t = setTimeout(() => {
      setRestitching(false);
      setCacheBust(Date.now());
      router.refresh();
    }, 180_000);
    return () => clearTimeout(t);
  }, [restitching, router]);

  // Backstop for the INITIAL stitch (the recurring "spinner never resolves,
  // refresh shows the video" bug — Yonah, weekly). The compose job now
  // broadcasts 'done', but Broadcast is fire-and-forget with no replay, so a
  // dropped message would still hang the spinner. While the initial stitch is
  // in flight (no video yet, not failed), poll the server (visible tabs only) so a
  // finished mp4_path is picked up even if the event never arrives.
  // Visibility-gated per the 2026-06/09 Supabase disk-IO audits: the
  // ungated 20s version of this loop was ~14 queries + an auth round-trip
  // per tick from BACKGROUNDED tabs, polling hardest exactly when a job
  // was stuck. 45s visible-only still catches a dropped broadcast fast;
  // returning to the tab refreshes immediately.
  useEffect(() => {
    if (effectiveMp4 || !composeJobId || composeFailed || composeCancelled) return;
    const id = setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      router.refresh();
    }, 45_000);
    function onVisible() {
      if (document.visibilityState === 'visible') router.refresh();
    }
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [effectiveMp4, composeJobId, composeFailed, composeCancelled, router]);

  if (composeFailed && !effectiveMp4) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', padding: '48px 24px', minHeight: 240, background: 'var(--linen-50)', border: '1px solid var(--tassel)', borderRadius: 'var(--r-lg)', textAlign: 'center' }}>
        <div aria-hidden="true" style={{ width: 36, height: 36, borderRadius: '50%', background: 'var(--tassel)', color: 'white', fontSize: 22, fontWeight: 700, display: 'flex', alignItems: 'center', justifyContent: 'center', marginBottom: 18 }}>!</div>
        <div style={{ fontFamily: 'var(--ff-display)', fontSize: 20, fontWeight: 500, color: 'var(--ink-900)', marginBottom: 8 }}>Stitching failed</div>
        <div style={{ fontSize: 13, color: 'var(--ink-500)', maxWidth: 360, lineHeight: 1.5, marginBottom: 16 }}>
          {humanizeRenderError(composeError)}
        </div>
        <button type="button" onClick={onBack} style={{ minHeight: 44, padding: '10px 18px', fontSize: 14, fontWeight: 500, background: 'white', color: 'var(--navy-700)', border: '1px solid var(--navy-700)', borderRadius: 8, cursor: 'pointer' }}>
          ← Back to clips
        </button>
      </div>
    );
  }

  // Without this branch, cancelling a compose mid-flight stuck the
  // operator on the stitching spinner forever. Same bug class as
  // MEMORY feedback_realtime_listeners_need_both_terminal_states.
  if (composeCancelled && !effectiveMp4) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', padding: '48px 24px', minHeight: 240, background: 'var(--linen-50)', border: '1px solid var(--ink-100)', borderRadius: 'var(--r-lg)', textAlign: 'center' }}>
        <div aria-hidden="true" style={{ width: 36, height: 36, borderRadius: '50%', background: 'var(--ink-300)', color: 'white', fontSize: 22, fontWeight: 700, display: 'flex', alignItems: 'center', justifyContent: 'center', marginBottom: 18 }}>×</div>
        <div style={{ fontFamily: 'var(--ff-display)', fontSize: 20, fontWeight: 500, color: 'var(--ink-900)', marginBottom: 8 }}>Cancelled</div>
        <div style={{ fontSize: 13, color: 'var(--ink-500)', maxWidth: 360, lineHeight: 1.5, marginBottom: 16 }}>
          You cancelled the stitch. Go back to clips and try again when you&apos;re ready.
        </div>
        <button type="button" onClick={onBack} style={{ minHeight: 44, padding: '10px 18px', fontSize: 14, fontWeight: 500, background: 'white', color: 'var(--navy-700)', border: '1px solid var(--navy-700)', borderRadius: 8, cursor: 'pointer' }}>
          ← Back to clips
        </button>
      </div>
    );
  }

  if (restitching) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', padding: '48px 24px', minHeight: 240, background: 'var(--linen-50)', border: '1px solid var(--ink-100)', borderRadius: 'var(--r-lg)', textAlign: 'center' }}>
        <div aria-hidden="true" style={{ width: 36, height: 36, borderRadius: '50%', border: '3px solid var(--ink-100)', borderTopColor: 'var(--navy-700)', animation: 'spin 0.9s linear infinite', marginBottom: 18 }} />
        <div style={{ fontFamily: 'var(--ff-display)', fontSize: 20, fontWeight: 500, color: 'var(--ink-900)', marginBottom: 8 }}>Re-stitching your video…</div>
        <div style={{ fontSize: 13, color: 'var(--ink-500)', maxWidth: 360, lineHeight: 1.5 }}>
          Re-joining your clips with the new transitions. No clips are being re-generated — usually under a minute. This updates automatically.
        </div>
        <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
      </div>
    );
  }

  if (!effectiveMp4) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', padding: '48px 24px', minHeight: 240, background: 'var(--linen-50)', border: '1px solid var(--ink-100)', borderRadius: 'var(--r-lg)', textAlign: 'center' }}>
        <div aria-hidden="true" style={{ width: 36, height: 36, borderRadius: '50%', border: '3px solid var(--ink-100)', borderTopColor: 'var(--navy-700)', animation: 'spin 0.9s linear infinite', marginBottom: 18 }} />
        <div style={{ fontFamily: 'var(--ff-display)', fontSize: 20, fontWeight: 500, color: 'var(--ink-900)', marginBottom: 8 }}>Stitching your video…</div>
        <div style={{ fontSize: 13, color: 'var(--ink-500)', maxWidth: 360, lineHeight: 1.5 }}>
          Modal is assembling all the clips into the final mp4. Usually 1–3 minutes. This page updates automatically when it&apos;s ready.
        </div>
        <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
      </div>
    );
  }

  // Re-stitch overwrites the same storage path. A session-only cacheBust
  // (the previous approach) is invisible on a fresh load, so iOS Safari
  // reused cached byte ranges from the old file and showed a broken
  // play icon. Always version with compose completed_at; fold in the
  // in-session counter so the player remounts before router.refresh lands.
  const version = cacheBust > 0
    ? `${mediaVersion ?? 'r'}-${cacheBust}`
    : mediaVersion;
  const videoUrl = publicVideoUrl(effectiveMp4, version);
  const posterUrl = effectiveThumb ? publicVideoUrl(effectiveThumb, version) : undefined;

  function jumpToClip(startS: number) {
    const v = videoRef.current;
    if (!v) return;
    v.currentTime = startS;
    v.play().catch(() => {
      // iOS may require user gesture; ignore the rejection
    });
  }

  return (
    <section>
      {editingLive && (
        <div
          role="status"
          style={{
            maxWidth: 360,
            margin: '0 auto 14px',
            padding: '12px 14px',
            background: 'var(--linen-50)',
            border: '1px solid var(--navy-700)',
            borderRadius: 10,
            fontSize: 13,
            lineHeight: 1.45,
            color: 'var(--ink-800)',
          }}
        >
          You are editing the live video. Saving on-screen text or
          transitions re-stitches in place and updates what is on
          torahtaichi.com immediately. No clips are re-rendered, and
          you do not need to publish again.
        </div>
      )}
      {/* 9:16 vertical player wrapped so it stays phone-shaped on
          desktop. Without maxWidth, width:100% + aspect-ratio 9/16
          rendered a viewport-spanning vertical column the operator
          couldn't see in one glance (Yonah 2026-05-29 screenshot:
          only player + Continue button visible, nothing else above the
          fold). The wrapper container keeps the scrub markers + clip
          labels aligned under the centered player on desktop and the
          full width on mobile (where maxWidth doesn't bind). */}
      {captionCheck && !captionCheck.ok && captionCheck.issue_count > 0 && (
        <div
          role="alert"
          style={{
            maxWidth: 360,
            margin: '0 auto 14px',
            padding: '10px 14px',
            background: '#FEF7E0',
            border: '1px solid #E5B94C',
            borderRadius: 10,
            fontSize: 13,
            lineHeight: 1.45,
            color: '#5C3D00',
          }}
        >
          <div style={{ fontWeight: 600, marginBottom: 4 }}>
            Caption timing check flagged {captionCheck.issue_count}{' '}
            {captionCheck.issue_count === 1 ? 'issue' : 'issues'}
          </div>
          <ul style={{ margin: '0 0 0 18px', padding: 0 }}>
            {captionCheck.issues.slice(0, 3).map((iss, idx) => (
              <li key={idx}>{iss.message}</li>
            ))}
          </ul>
          {captionCheck.issue_count > 3 && (
            <div style={{ marginTop: 4, fontSize: 12, opacity: 0.85 }}>
              +{captionCheck.issue_count - 3} more — watch the preview before posting.
            </div>
          )}
        </div>
      )}
      <div style={{ maxWidth: 360, margin: '0 auto' }}>
      <video
        key={videoUrl}
        ref={videoRef}
        src={videoUrl}
        poster={posterUrl}
        controls
        playsInline
        // No crossOrigin (the frame picker still sets it to export a canvas)
        // and NO <track> child. On iOS, WebKit passes <track> sources to
        // AVFoundation as out-of-band tracks when it builds the asset; with
        // our data: VTT the whole player failed (black, crossed-out play)
        // on every stitched file while the Live page's track-less player
        // played the same mp4s (storage logs 2026-11-23/24). Cues are added
        // after metadata loads instead; see addCaptionCues.
        onLoadedMetadata={(e) => addCaptionCues(e.currentTarget, captionsVttDataUrl)}
        style={{
          width: '100%',
          aspectRatio: '9 / 16',
          borderRadius: 8,
          background: 'var(--ink-900)',
          display: 'block',
        }}
      />

      {/* Scrub markers below the player — tap to jump (spec §4 Phase 4) */}
      {totalDurationS > 0 && clipBoundariesS.length > 1 && (
        <div
          style={{
            position: 'relative',
            height: 24,
            marginTop: 10,
            display: 'flex',
            alignItems: 'center',
          }}
        >
          {/* Track background */}
          <div
            style={{
              position: 'absolute',
              left: 0,
              right: 0,
              height: 4,
              background: 'var(--ink-100)',
              borderRadius: 2,
            }}
          />
          {/* Clip boundary markers */}
          {clipBoundariesS.map((s, i) => (
            <button
              key={i}
              type="button"
              onClick={() => jumpToClip(s)}
              title={`Clip ${i + 1}`}
              style={{
                position: 'absolute',
                left: `${(s / totalDurationS) * 100}%`,
                transform: 'translateX(-50%)',
                width: 18,
                height: 18,
                borderRadius: '50%',
                background: i === 0 ? 'var(--navy-800)' : 'var(--navy-700)',
                border: '2px solid white',
                cursor: 'pointer',
                padding: 0,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
              aria-label={`Jump to clip ${i + 1}`}
            />
          ))}
        </div>
      )}

      {/* Clip labels row */}
      {clipBoundariesS.length > 0 && (
        <div
          style={{
            display: 'flex',
            marginTop: 4,
          }}
        >
          {clipBoundariesS.map((s, i) => (
            <button
              key={i}
              type="button"
              onClick={() => jumpToClip(s)}
              style={{
                flex: i === clipBoundariesS.length - 1
                  ? `${((totalDurationS - s) / totalDurationS) * 100}%`
                  : `${((clipBoundariesS[i + 1] - s) / totalDurationS) * 100}%`,
                background: 'none',
                border: 'none',
                fontSize: 10,
                color: 'var(--ink-500)',
                cursor: 'pointer',
                textAlign: 'left',
                padding: '2px 0',
                minHeight: 24,
              }}
            >
              {i + 1}
            </button>
          ))}
        </div>
      )}
      </div>

      {/* Transitions control — Auto by default; adjust + re-stitch (no
          re-generation). Kept phone-width to align with the player. */}
      <div style={{ maxWidth: 360, margin: '0 auto' }}>
        <TransitionsControl
          videoId={videoId}
          autoCutTypes={autoCutTypes}
          cutOverrides={cutOverrides}
          clipBoundariesS={clipBoundariesS}
          onRestitchStart={startRestitch}
        />
        <OnScreenTextControl
          videoId={videoId}
          hookText={hookText}
          captionOverride={captionOverride}
          enabled={burnOnScreenText}
          cutOverrides={cutOverrides}
          onRestitchStart={startRestitch}
          editingLive={editingLive}
        />
      </div>

      {/* Sticky bottom action bar */}
      <div
        style={{
          position: 'sticky',
          bottom: 0,
          background: 'white',
          borderTop: '1px solid var(--ink-100)',
          padding: '10px 0 max(16px, env(safe-area-inset-bottom))',
          marginTop: 18,
        }}
      >
        <button
          type="button"
          onClick={onAdvance}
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
            cursor: 'pointer',
          }}
        >
          {editingLive ? 'Back to live page →' : 'Continue to posting →'}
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
            ← Back to clips
          </button>
        </div>
      </div>
    </section>
  );
}
