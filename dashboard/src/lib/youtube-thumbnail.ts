/**
 * Setting a custom thumbnail on a YouTube Short, safely.
 *
 * YouTube's thumbnails.set docs: for a Short, call it only after the video has
 * finished processing (processingDetails.processingStatus === 'succeeded');
 * called earlier, the request can return 200 and the custom cover is still
 * dropped. Chanukah (Dec 3 2026) hit exactly that: no error was recorded and
 * the live Short kept YouTube's auto frame.
 *
 * So: poll videos.list?part=processingDetails with a bounded backoff, then
 * call thumbnails.set. If processing hasn't finished inside the budget the
 * outcome is `pending` (never a silent drop) and the caller records an event
 * so the operator can retry from the "Change the YouTube thumbnail" picker.
 *
 * Pure module on purpose (no '@/' imports, fetch/sleep/clock injectable) so
 * node:test can run it with the YouTube API mocked.
 */

const THUMBNAILS_ENDPOINT = 'https://www.googleapis.com/upload/youtube/v3/thumbnails/set';
const VIDEOS_ENDPOINT = 'https://www.googleapis.com/youtube/v3/videos';

/**
 * How long one request may spend waiting for YouTube to finish processing.
 * The dashboard sets no maxDuration, so server actions run on the project's
 * default function limit (Vercel Fluid Compute: 300 s on Hobby). The upload
 * path has already spent time streaming the MP4 and may post other channels
 * afterwards, so keep this well inside that: 45 s covers a ~15 MB Short in
 * practice, and anything slower becomes `pending` instead of timing out the
 * whole action.
 */
export const THUMBNAIL_PROCESSING_BUDGET_MS = 45_000;

export type ThumbnailOutcome =
  | { status: 'applied' }
  /** YouTube was still processing when the budget ran out. Nothing was sent. */
  | { status: 'pending'; error: string; waitedMs: number }
  | { status: 'failed'; error: string };

export interface ThumbnailDeps {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** 2s, 3s, 4s, 5s, 6s, 7s, then 8s between polls. */
export function backoffDelayMs(attempt: number): number {
  return Math.min(2000 + attempt * 1000, 8000);
}

type Processing =
  | { state: 'succeeded' }
  | { state: 'processing'; raw: string }
  | { state: 'failed'; error: string };

async function readProcessing(
  f: typeof fetch,
  videoId: string,
  accessToken: string,
): Promise<Processing> {
  const res = await f(
    `${VIDEOS_ENDPOINT}?part=processingDetails&id=${encodeURIComponent(videoId)}`,
    { headers: { Authorization: `Bearer ${accessToken}` } },
  );
  if (!res.ok) {
    return {
      state: 'failed',
      error: `videos.list ${res.status}: ${(await res.text()).slice(0, 300)}`,
    };
  }
  const body = (await res.json()) as {
    items?: Array<{ processingDetails?: { processingStatus?: string } }>;
  };
  const status = body.items?.[0]?.processingDetails?.processingStatus;
  if (status === 'succeeded') return { state: 'succeeded' };
  if (status === 'failed' || status === 'terminated') {
    return { state: 'failed', error: `YouTube video processing ${status}` };
  }
  // 'processing', or the video / processingDetails isn't visible yet.
  return { state: 'processing', raw: status ?? 'not visible yet' };
}

/**
 * Upload `thumbnailUrl`'s image to a YouTube video once it has finished
 * processing. Never throws.
 */
export async function setThumbnailWhenProcessed(args: {
  videoId: string;
  accessToken: string;
  thumbnailUrl: string;
  budgetMs?: number;
  deps?: ThumbnailDeps;
}): Promise<ThumbnailOutcome> {
  const f = args.deps?.fetch ?? fetch;
  const sleep = args.deps?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = args.deps?.now ?? Date.now;
  const budgetMs = args.budgetMs ?? THUMBNAIL_PROCESSING_BUDGET_MS;

  try {
    // Fetch the image first: a bad URL should fail fast, not after a wait.
    const thumbRes = await f(args.thumbnailUrl);
    if (!thumbRes.ok) {
      return { status: 'failed', error: `could not download thumbnail (${thumbRes.status})` };
    }
    const thumbBytes = await thumbRes.arrayBuffer();
    const contentType = thumbRes.headers.get('content-type') ?? 'image/jpeg';

    const startedAt = now();
    const deadline = startedAt + budgetMs;
    let lastSeen = 'unknown';
    for (let attempt = 0; ; attempt++) {
      const p = await readProcessing(f, args.videoId, args.accessToken);
      if (p.state === 'succeeded') break;
      if (p.state === 'failed') return { status: 'failed', error: p.error };
      lastSeen = p.raw;
      const delay = backoffDelayMs(attempt);
      if (now() + delay > deadline) {
        const waitedMs = now() - startedAt;
        return {
          status: 'pending',
          waitedMs,
          error:
            `YouTube was still processing the video after ${Math.round(waitedMs / 1000)}s ` +
            `(status: ${lastSeen}); the custom thumbnail was not sent. ` +
            'Use "Change the YouTube thumbnail" on the video once it has finished processing.',
        };
      }
      await sleep(delay);
    }

    const setRes = await f(
      `${THUMBNAILS_ENDPOINT}?videoId=${encodeURIComponent(args.videoId)}&uploadType=media`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${args.accessToken}`, 'Content-Type': contentType },
        body: thumbBytes,
      },
    );
    if (!setRes.ok) {
      return {
        status: 'failed',
        error: `thumbnails.set ${setRes.status}: ${(await setRes.text()).slice(0, 300)}`,
      };
    }
    return { status: 'applied' };
  } catch (err) {
    return {
      status: 'failed',
      error: `thumbnail step threw: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
