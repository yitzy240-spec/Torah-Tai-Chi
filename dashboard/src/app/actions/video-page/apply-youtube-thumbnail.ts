'use server';

// Applies an operator-picked cover frame to a Short that is ALREADY live on
// YouTube (thumbnails.set on the stored video id). Also saves the pick to
// videos.youtube_thumbnail_url so later posts reuse it. Returns YouTube's
// reason when it refuses instead of failing silently.
//
// Every outcome is written to execution_events (youtube.thumbnail.applied /
// .pending / .apply_failed), including early failures such as a signed-out
// session or a missing YouTube post, so a click that "didn't work" always
// leaves a trace. thumbnails.set only sticks once YouTube has finished
// processing the Short, so setVideoThumbnail waits (bounded) for that; a video
// still processing comes back as `pending` and can simply be retried.

import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { setVideoThumbnail } from '@/lib/youtube';
import { saveYouTubeThumbnail } from './save-youtube-thumbnail';
import { logEvent } from '@/lib/events';

async function logApplyFailed(
  videoId: string,
  stage: string,
  message: string,
  details: Record<string, unknown> = {},
): Promise<void> {
  await logEvent({
    actor: 'youtube', level: 'warn', event: 'youtube.thumbnail.apply_failed',
    subjectType: 'video', subjectId: videoId,
    message: `Applying thumbnail to live Short failed (${stage}): ${message}`,
    details: { stage, ...details },
  });
}

export async function applyYouTubeThumbnailToPost(
  videoId: string,
  jpegBase64: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const userClient = await createClient();
  const { data: { user } } = await userClient.auth.getUser();
  if (!user) {
    await logApplyFailed(videoId, 'auth', 'Not authenticated');
    return { ok: false, error: 'Not authenticated' };
  }

  const supabase = createServiceClient();
  const { data: post } = await supabase
    .from('posts')
    .select('buffer_update_id')
    .eq('video_id', videoId)
    .eq('platform', 'youtube')
    .in('status', ['published', 'scheduled'])
    .not('buffer_update_id', 'is', null)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  const youtubeId = post?.buffer_update_id as string | undefined;
  if (!youtubeId) {
    await logApplyFailed(videoId, 'no_youtube_post', 'No YouTube post found for this video.');
    return { ok: false, error: 'No YouTube post found for this video.' };
  }

  let url: string;
  try {
    ({ url } = await saveYouTubeThumbnail(videoId, jpegBase64));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await logApplyFailed(videoId, 'save', msg, { youtubeVideoId: youtubeId });
    return { ok: false, error: msg };
  }

  const outcome = await setVideoThumbnail(youtubeId, url);
  if (outcome.status === 'pending') {
    await logEvent({
      actor: 'youtube', level: 'warn', event: 'youtube.thumbnail.pending',
      subjectType: 'video', subjectId: videoId,
      message: `YouTube custom thumbnail not sent yet: ${outcome.error}`,
      details: { youtubeVideoId: youtubeId, url, waitedMs: outcome.waitedMs, source: 'apply' },
    });
    // The pick is already saved on the video, so retrying from the picker works.
    return { ok: false, error: outcome.error };
  }
  if (outcome.status === 'failed') {
    await logApplyFailed(videoId, 'youtube', outcome.error, { youtubeVideoId: youtubeId, url });
    return { ok: false, error: `YouTube did not accept the thumbnail: ${outcome.error}` };
  }
  await logEvent({
    actor: 'youtube', level: 'action', event: 'youtube.thumbnail.applied',
    subjectType: 'video', subjectId: videoId,
    message: 'Applied picked cover to live YouTube Short',
    details: { youtubeVideoId: youtubeId, url, source: 'apply' },
  });
  return { ok: true };
}
