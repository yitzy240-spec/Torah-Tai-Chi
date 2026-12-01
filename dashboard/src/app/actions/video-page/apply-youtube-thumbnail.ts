'use server';

// Applies an operator-picked cover frame to a Short that is ALREADY live on
// YouTube (thumbnails.set on the stored video id). Also saves the pick to
// videos.youtube_thumbnail_url so later posts reuse it. Returns YouTube's
// reason when it refuses instead of failing silently.

import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { setVideoThumbnail } from '@/lib/youtube';
import { saveYouTubeThumbnail } from './save-youtube-thumbnail';
import { logEvent } from '@/lib/events';

export async function applyYouTubeThumbnailToPost(
  videoId: string,
  jpegBase64: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const userClient = await createClient();
  const { data: { user } } = await userClient.auth.getUser();
  if (!user) return { ok: false, error: 'Not authenticated' };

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
  if (!youtubeId) return { ok: false, error: 'No YouTube post found for this video.' };

  let url: string;
  try {
    ({ url } = await saveYouTubeThumbnail(videoId, jpegBase64));
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }

  const err = await setVideoThumbnail(youtubeId, url);
  if (err) {
    await logEvent({
      actor: 'youtube', level: 'warn', event: 'youtube.thumbnail.apply_failed',
      subjectType: 'video', subjectId: videoId,
      message: `Applying thumbnail to live Short failed: ${err}`,
      details: { youtubeVideoId: youtubeId, url },
    });
    return { ok: false, error: `YouTube did not accept the thumbnail: ${err}` };
  }
  await logEvent({
    actor: 'youtube', level: 'action', event: 'youtube.thumbnail.applied',
    subjectType: 'video', subjectId: videoId,
    message: 'Applied picked cover to live YouTube Short',
    details: { youtubeVideoId: youtubeId, url },
  });
  return { ok: true };
}
