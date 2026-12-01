// One-time repair: Yonah's Vayeshev Short (2026-12-01) went up with YouTube's
// auto-picked frame instead of the cover saved in the dashboard, because the
// thumbnails.set result used to be ignored. This applies the saved cover
// (videos.youtube_thumbnail_url, else videos.thumb_path) to that one Short.
//
// Runs from the daily reconcile-posts cron. Idempotent: once it succeeds it
// logs `youtube.thumbnail.repaired` and never calls YouTube again; failures
// are logged as `youtube.thumbnail.repair_failed` (with YouTube's reason)
// and retried on the next run. Safe to delete after it has succeeded.

import { createServiceClient } from '@/lib/supabase/service';
import { logEvent } from '@/lib/events';
import { setVideoThumbnail } from '@/lib/youtube';

const VIDEO_ID = '27580aa9-12f9-4eda-b84d-495660da6726';
const YOUTUBE_VIDEO_ID = 'u8CLtyxrgcE';

export async function repairVayeshevYouTubeThumbnail(): Promise<{ status: 'done' | 'already-done' | 'failed' | 'skipped'; detail?: string }> {
  const admin = createServiceClient();

  const { data: done } = await admin
    .from('execution_events')
    .select('id')
    .eq('event', 'youtube.thumbnail.repaired')
    .eq('subject_id', VIDEO_ID)
    .limit(1);
  if (done && done.length > 0) return { status: 'already-done' };

  const { data: post } = await admin
    .from('posts')
    .select('buffer_update_id')
    .eq('video_id', VIDEO_ID)
    .eq('platform', 'youtube')
    .eq('status', 'published')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!post || post.buffer_update_id !== YOUTUBE_VIDEO_ID) return { status: 'skipped', detail: 'post not found' };

  const { data: video } = await admin
    .from('videos')
    .select('thumb_path, youtube_thumbnail_url')
    .eq('id', VIDEO_ID)
    .single();
  const url = (video?.youtube_thumbnail_url as string | null)
    ?? (video?.thumb_path
      ? admin.storage.from('videos').getPublicUrl(video.thumb_path as string).data?.publicUrl
      : undefined);
  if (!url) return { status: 'skipped', detail: 'no saved cover' };

  const err = await setVideoThumbnail(YOUTUBE_VIDEO_ID, url);
  if (err) {
    await logEvent({ actor: 'youtube', level: 'warn', event: 'youtube.thumbnail.repair_failed', subjectType: 'video', subjectId: VIDEO_ID, message: `Thumbnail repair failed: ${err}`, details: { youtubeVideoId: YOUTUBE_VIDEO_ID, url } });
    return { status: 'failed', detail: err };
  }
  await logEvent({ actor: 'youtube', level: 'action', event: 'youtube.thumbnail.repaired', subjectType: 'video', subjectId: VIDEO_ID, message: 'Applied saved cover to Vayeshev Short', details: { youtubeVideoId: YOUTUBE_VIDEO_ID, url } });
  return { status: 'done' };
}
