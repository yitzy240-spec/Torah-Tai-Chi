"""Time script words to speech without changing the on-screen wording.

The spoken caption *text* always comes from the clip voiceover (or the
admin caption override), word for word. Audio is used only to recover
when each of those words is spoken:

  1. Transcribe the stitched soundtrack with local faster-whisper
     (CPU, no paid API, no new secrets).
  2. Map each script word onto a recognized word timestamp with a
     tolerant SequenceMatcher + similarity alignment.
  3. Even-split any unaligned span between its neighboring anchors, over
     the *voiced* time only: detected pauses (ffmpeg silencedetect) are
     skipped, so unaligned words never get timed inside a pause.
  4. If too little of the script can be anchored, fall back to an even
     word-count split over the content window.

When the admin caption override has one newline-separated paragraph per
clip, the override is display text only: each clip's own voiceover (what
is actually spoken, phonetic spellings and all) is timed against the audio,
and that clip's override words are mapped onto those timings
(`timed_override_words`).

The Whisper model is imported lazily so unit tests and the dashboard
never need it.
"""
from __future__ import annotations

import difflib
import os
import re
import subprocess
import unicodedata
from pathlib import Path
from typing import Any, Sequence

# Drop below this fraction of anchored script words and the caller should
# treat the whole segment as unaligned (even-split fallback).
MIN_ANCHOR_RATIO = 0.40
DEFAULT_WHISPER_MODEL = "base"
_WORD_RE = re.compile(r"[^a-z0-9]+")

# Pauses at least this long (seconds) count as silence for caption timing.
SILENCE_MIN_DUR_S = 0.30
SILENCE_NOISE_DB = -35.0
# Voiced slivers shorter than this next to a pause are speech tails, not
# room for another caption word.
MIN_VOICED_SLIVER_S = 0.15

_whisper_model = None
_whisper_model_name: str | None = None
_SILENCE_START_RE = re.compile(r"silence_start:\s*(-?[0-9.]+)")
_SILENCE_END_RE = re.compile(r"silence_end:\s*(-?[0-9.]+)")


def normalize_word(word: str) -> str:
    """Fold a token for matching: case, accents, punctuation, apostrophes."""
    text = unicodedata.normalize("NFKD", word or "")
    text = text.encode("ascii", "ignore").decode("ascii")
    return _WORD_RE.sub("", text.lower())


def words_are_similar(a: str, b: str) -> bool:
    """True when two already-normalized tokens should be treated as a match."""
    if not a or not b:
        return False
    if a == b:
        return True
    if a.rstrip("s") == b.rstrip("s") and min(len(a), len(b)) >= 3:
        return True
    # Names and romanizations often differ by a letter (Yaakov/Yakov, Sui/Suei).
    if len(a) >= 3 and len(b) >= 3 and (a in b or b in a):
        return True
    return difflib.SequenceMatcher(None, a, b).ratio() >= 0.75


def _pair_replace(
    script_slice: list[tuple[int, str]],
    rec_slice: list[tuple[int, str]],
) -> list[tuple[int, int]]:
    """Best-effort pairs inside a SequenceMatcher 'replace' block."""
    if not script_slice or not rec_slice:
        return []
    a_norms = [n for _, n in script_slice]
    b_norms = [n for _, n in rec_slice]
    matcher = difflib.SequenceMatcher(a=a_norms, b=b_norms, autojunk=False)
    pairs: list[tuple[int, int]] = []
    used_rec: set[int] = set()
    used_script: set[int] = set()
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag != "equal":
            continue
        for k in range(i2 - i1):
            si = script_slice[i1 + k][0]
            ri = rec_slice[j1 + k][0]
            pairs.append((si, ri))
            used_script.add(si)
            used_rec.add(ri)
    # Greedy similarity pass for leftovers, preserving order.
    rec_cursor = 0
    for s_idx, s_norm in script_slice:
        if s_idx in used_script or not s_norm:
            continue
        best: tuple[int, int] | None = None
        for offset, (r_idx, r_norm) in enumerate(rec_slice[rec_cursor:], start=rec_cursor):
            if r_idx in used_rec or not r_norm:
                continue
            if words_are_similar(s_norm, r_norm):
                best = (offset, r_idx)
                break
        if best is not None:
            rec_cursor, r_idx = best
            pairs.append((s_idx, r_idx))
            used_script.add(s_idx)
            used_rec.add(r_idx)
            rec_cursor += 1
    return pairs


def detect_silences(
    audio_path: Path,
    *,
    noise_db: float = SILENCE_NOISE_DB,
    min_dur: float = SILENCE_MIN_DUR_S,
) -> list[tuple[float, float]]:
    """Return [(start, end)] pauses in the soundtrack (ffmpeg silencedetect).

    Never raises: on any failure it returns [], which keeps the old
    behavior (no pause awareness).
    """
    try:
        result = subprocess.run(
            [
                os.environ.get("FFMPEG_BIN", "ffmpeg"), "-hide_banner", "-nostats",
                "-i", str(audio_path),
                "-vn", "-af", f"silencedetect=noise={noise_db}dB:d={min_dur}",
                "-f", "null", "-",
            ],
            capture_output=True, text=True, timeout=300, check=False,
        )
    except Exception as err:  # pragma: no cover - environment dependent
        print(f"[captions] silence detection skipped ({type(err).__name__}: {err})")
        return []
    spans: list[tuple[float, float]] = []
    start: float | None = None
    for line in (result.stderr or "").splitlines():
        m = _SILENCE_START_RE.search(line)
        if m:
            start = max(0.0, float(m.group(1)))
            continue
        m = _SILENCE_END_RE.search(line)
        if m and start is not None:
            end = float(m.group(1))
            if end > start:
                spans.append((start, end))
            start = None
    return spans


def _voiced_segments(
    start: float, end: float, silences: Sequence[tuple[float, float]],
) -> list[tuple[float, float]]:
    """[start, end] minus detected pauses. Falls back to the whole span."""
    if end <= start:
        return [(start, end)]
    segs: list[tuple[float, float]] = []
    cursor = start
    for s, e in sorted(silences):
        if e <= cursor or s >= end:
            continue
        if s > cursor:
            segs.append((cursor, min(s, end)))
        cursor = max(cursor, e)
        if cursor >= end:
            break
    if cursor < end:
        segs.append((cursor, end))
    kept = [(a, b) for a, b in segs if b - a >= MIN_VOICED_SLIVER_S]
    return kept or segs or [(start, end)]


def _spread_over_voiced(
    n: int,
    start: float,
    end: float,
    silences: Sequence[tuple[float, float]] = (),
) -> list[tuple[float, float]]:
    """Give n words equal slots of *voiced* time inside [start, end].

    Slot boundaries are mapped back onto the real timeline, so no word
    starts inside a pause (words whose slot straddles one simply hold
    through it).
    """
    if n <= 0:
        return []
    segs = _voiced_segments(start, end, silences)
    total = sum(b - a for a, b in segs)
    if total <= 0:
        return [(start, start)] * n
    slot = total / n

    def to_real(x: float, *, is_end: bool) -> float:
        acc = 0.0
        for idx, (a, b) in enumerate(segs):
            length = b - a
            inside = x <= acc + length + 1e-9 if is_end else x < acc + length - 1e-9
            if inside:
                pos = a + max(0.0, x - acc)
                if not is_end and idx + 1 < len(segs) and b - pos < MIN_VOICED_SLIVER_S:
                    # Would start in the last instant before a pause: it
                    # belongs after the pause.
                    return segs[idx + 1][0]
                if is_end and idx > 0 and pos - a < MIN_VOICED_SLIVER_S:
                    # Would end just after a pause began: end before it.
                    return segs[idx - 1][1]
                return pos
            acc += length
        return segs[-1][1]

    out: list[tuple[float, float]] = []
    for k in range(n):
        w_start = to_real(k * slot, is_end=False)
        w_end = to_real((k + 1) * slot, is_end=True)
        out.append((w_start, max(w_start, w_end)))
    return out


def _spread_words(
    words: Sequence[str],
    start: float,
    end: float,
    silences: Sequence[tuple[float, float]] = (),
) -> list[dict[str, Any]]:
    spans = _spread_over_voiced(len(words), start, end, silences)
    return [
        {"word": w, "start": a, "end": b, "aligned": False}
        for w, (a, b) in zip(words, spans)
    ]


# A recognized word stamped with (almost) no duration is a Whisper
# timestamp glitch, not speech. Real words last >= ~0.06s.
COLLAPSED_WORD_MAX_S = 0.01


def drop_collapsed_words(
    recognized: Sequence[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Drop recognized words whose timestamps collapsed to a single instant.

    Primed with the script, Whisper can repeat a phrase and stamp the
    repeat (or the original) with zero-length words, all at one time
    (Shemot, Dec 30: "Temple, where the priests had a similar idea." at
    30.09s). Script words anchored to those stamps pile up at that
    instant, so the minimum-duration polish merges them into one big
    caption that ends early and leaves seconds of speech uncaptioned.
    Dropping the collapsed stamps lets those script words anchor to a
    correctly timed copy, or be spread over the voiced audio between
    the neighbouring anchors.
    """
    kept: list[dict[str, Any]] = []
    dropped: list[str] = []
    for w in recognized:
        dur = float(w["end"]) - float(w["start"])
        if dur <= COLLAPSED_WORD_MAX_S and normalize_word(str(w.get("word") or "")):
            dropped.append(str(w.get("word") or "").strip())
            continue
        kept.append(w)
    if dropped:
        print(
            f"[captions] ignored {len(dropped)} Whisper word(s) with collapsed "
            f"timestamps: {' '.join(dropped)}"
        )
    return kept


def align_script_to_timings(
    script_words: Sequence[str],
    recognized: Sequence[dict[str, Any]],
    *,
    min_anchor_ratio: float = MIN_ANCHOR_RATIO,
    silences: Sequence[tuple[float, float]] = (),
) -> list[dict[str, Any]]:
    """Map script words onto recognized word timings.

    `silences` are detected pauses; words that have to be interpolated
    between two anchors are only placed in voiced time, never inside a pause.

    Returns a list of {word, start, end, aligned} in script order, or an
    empty list when too few words can be anchored (caller should fall
    back to an even split).
    """
    if not script_words:
        return []
    recognized = drop_collapsed_words(recognized)
    script_norm = [(i, normalize_word(w)) for i, w in enumerate(script_words)]
    rec_items = [
        (i, normalize_word(str(w.get("word") or "")))
        for i, w in enumerate(recognized)
    ]
    rec_usable = [(i, n) for i, n in rec_items if n]
    if not rec_usable:
        return []

    matcher = difflib.SequenceMatcher(
        a=[n for _, n in script_norm],
        b=[n for _, n in rec_usable],
        autojunk=False,
    )
    anchors: dict[int, tuple[float, float]] = {}
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == "equal":
            for k in range(i2 - i1):
                script_i = script_norm[i1 + k][0]
                rec_i = rec_usable[j1 + k][0]
                anchors[script_i] = (
                    float(recognized[rec_i]["start"]),
                    float(recognized[rec_i]["end"]),
                )
        elif tag == "replace":
            for script_i, rec_i in _pair_replace(
                script_norm[i1:i2], rec_usable[j1:j2],
            ):
                anchors[script_i] = (
                    float(recognized[rec_i]["start"]),
                    float(recognized[rec_i]["end"]),
                )

    if len(anchors) / len(script_words) < min_anchor_ratio:
        return []

    times: list[tuple[float, float] | None] = [None] * len(script_words)
    for i, span in anchors.items():
        times[i] = span

    def _avg_dur() -> float:
        durs = [max(0.0, e - s) for s, e in anchors.values()]
        if not durs:
            return 0.30
        return max(0.12, sum(durs) / len(durs))

    def _fill(lo: int, hi: int, start: float, end: float) -> None:
        n = hi - lo
        if n <= 0:
            return
        span = end - start
        if span <= 0:
            # Neighbors overlap or reversed — park the gap at `start`.
            for k in range(lo, hi):
                times[k] = (start, start)
            return
        for idx, span_k in zip(range(lo, hi), _spread_over_voiced(n, start, end, silences)):
            times[idx] = span_k

    i = 0
    n = len(script_words)
    avg = _avg_dur()
    while i < n:
        if times[i] is not None:
            i += 1
            continue
        j = i
        while j < n and times[j] is None:
            j += 1
        if i == 0 and j == n:
            return []
        if i == 0:
            gap_end = times[j][0]  # type: ignore[index]
            gap_start = max(0.0, gap_end - avg * (j - i))
            _fill(i, j, gap_start, gap_end)
        elif j == n:
            gap_start = times[i - 1][1]  # type: ignore[index]
            _fill(i, j, gap_start, gap_start + avg * (j - i))
        else:
            _fill(i, j, times[i - 1][1], times[j][0])  # type: ignore[index]
        i = j

    # Make starts monotonic and give zero-width words a short life.
    out: list[dict[str, Any]] = []
    prev_end = 0.0
    for idx, word in enumerate(script_words):
        start, end = times[idx]  # type: ignore[misc]
        start = max(0.0, start)
        end = max(start, end)
        if start < prev_end:
            start = prev_end
            end = max(end, start)
        if end <= start:
            end = start + 0.05
        if out and start < out[-1]["end"]:
            # Don't pull the previous cue backward; just start here.
            start = out[-1]["end"]
            end = max(end, start + 0.05)
        out.append({
            "word": word,
            "start": start,
            "end": end,
            "aligned": idx in anchors,
        })
        prev_end = end
    return out


def script_text_for_captions(
    clips: Sequence[Any],
    caption_override: str = "",
) -> str:
    override = (caption_override or "").strip()
    if override:
        return override
    parts: list[str] = []
    for clip in clips:
        voice = getattr(clip, "voiceover", None)
        if voice is None and isinstance(clip, dict):
            voice = clip.get("voiceover")
        text = (voice or "").strip()
        if text:
            parts.append(text)
    return " ".join(parts)


def get_whisper_model(model_size: str = DEFAULT_WHISPER_MODEL):
    """Load (and cache) a CPU faster-whisper model."""
    global _whisper_model, _whisper_model_name
    if _whisper_model is not None and _whisper_model_name == model_size:
        return _whisper_model
    from faster_whisper import WhisperModel

    _whisper_model = WhisperModel(model_size, device="cpu", compute_type="int8")
    _whisper_model_name = model_size
    return _whisper_model


def transcribe_word_timings(
    audio_path: Path,
    *,
    prompt: str = "",
    model_size: str = DEFAULT_WHISPER_MODEL,
    content_end: float | None = None,
) -> list[dict[str, Any]]:
    """Return recognized {word, start, end} from a local Whisper pass."""
    model = get_whisper_model(model_size)
    hint = " ".join((prompt or "").split())
    # Whisper only consults a short initial prompt; keep the start of the script.
    if len(hint) > 800:
        hint = hint[:800]
    segments, _info = model.transcribe(
        str(audio_path),
        language="en",
        word_timestamps=True,
        beam_size=5,
        vad_filter=True,
        condition_on_previous_text=False,
        initial_prompt=hint or None,
    )
    words: list[dict[str, Any]] = []
    for seg in segments:
        for w in (seg.words or []):
            token = (w.word or "").strip()
            if not token:
                continue
            start = float(w.start)
            end = float(w.end)
            if content_end is not None and start >= content_end:
                continue
            words.append({"word": token, "start": start, "end": end})
    return words


# Voiced audio this long (seconds) with no recognized word means Whisper
# skipped speech. Primed with the script as its initial prompt, it can
# emit a few "." tokens and drop the first ~30s outright (Mikeitz, Dec 9),
# which squeezed every caption up to there late and out of sync.
MAX_UNHEARD_SPEECH_S = 4.0


def longest_unheard_speech(
    recognized: Sequence[dict[str, Any]],
    silences: Sequence[tuple[float, float]],
    content_end: float,
) -> float:
    """Longest stretch of voiced (non-silent) audio with no recognized word."""
    spans = sorted(
        (float(w["start"]), float(w["end"]))
        for w in recognized
        if normalize_word(str(w.get("word") or ""))
        and (content_end <= 0 or float(w["start"]) < content_end)
    )
    end_t = content_end if content_end > 0 else (spans[-1][1] if spans else 0.0)
    gaps: list[tuple[float, float]] = []
    cursor = 0.0
    for start, end in spans:
        if start > cursor:
            gaps.append((cursor, start))
        cursor = max(cursor, end)
    if end_t > cursor:
        gaps.append((cursor, end_t))
    longest = 0.0
    for a, b in gaps:
        quiet = sum(
            max(0.0, min(b, e) - max(a, s)) for s, e in silences
        )
        longest = max(longest, (b - a) - quiet)
    return longest


def transcribe_checked(
    audio_path: Path,
    *,
    prompt: str = "",
    content_end: float | None = None,
    silences: Sequence[tuple[float, float]] = (),
    model_size: str = DEFAULT_WHISPER_MODEL,
) -> list[dict[str, Any]]:
    """Whisper pass primed with the script, re-run unprimed if it skipped speech.

    The primed pass is kept unless it left more than MAX_UNHEARD_SPEECH_S
    of voiced audio without a word and the unprimed pass hears more.
    """
    end = float(content_end or 0.0)
    rec = transcribe_word_timings(
        audio_path, prompt=prompt, model_size=model_size, content_end=content_end,
    )
    if not prompt:
        return rec
    unheard = longest_unheard_speech(rec, silences, end)
    if unheard <= MAX_UNHEARD_SPEECH_S:
        return rec
    plain = transcribe_word_timings(
        audio_path, prompt="", model_size=model_size, content_end=content_end,
    )
    plain_unheard = longest_unheard_speech(plain, silences, end)
    print(
        f"[captions] primed Whisper missed {unheard:.1f}s of speech; "
        f"unprimed pass missed {plain_unheard:.1f}s"
    )
    return plain if plain_unheard < unheard else rec


def _clip_words_to_content(
    aligned: Sequence[dict[str, Any]], content_end: float,
) -> list[dict[str, Any]]:
    """Drop anything that would paint over the end card."""
    clipped: list[dict[str, Any]] = []
    for w in aligned:
        start = max(0.0, min(float(w["start"]), content_end))
        end = max(start, min(float(w["end"]), content_end))
        if end - start <= 0.01 or start >= content_end:
            continue
        clipped.append({**w, "start": start, "end": end})
    return clipped


DEFAULT_CAPTION_ALIGNER = "forced"


def get_caption_aligner_mode(override: str | None = None) -> str:
    """Return the active caption alignment backend ('forced', 'auto', or 'whisper').

    Controlled via the CAPTION_ALIGNER environment variable (default: 'forced',
    which runs CTC forced alignment via torchaudio MMS_FA and falls back to
    Whisper automatically if alignment fails or confidence is low).
    """
    import os

    raw = (override if override is not None else os.environ.get("CAPTION_ALIGNER", DEFAULT_CAPTION_ALIGNER))
    mode = (raw or DEFAULT_CAPTION_ALIGNER).strip().lower()
    if mode in ("whisper", "forced", "auto"):
        return mode
    return DEFAULT_CAPTION_ALIGNER


def timed_script_words_with_meta(
    audio_path: Path,
    script_text: str,
    content_end: float,
    *,
    model_size: str = DEFAULT_WHISPER_MODEL,
    recognized: Sequence[dict[str, Any]] | None = None,
    silences: Sequence[tuple[float, float]] | None = None,
    aligner_mode: str | None = None,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Align script words to speech and return (words, metadata).

    When recognized is passed explicitly (tests / pre-transcribed fixtures),
    uses the Whisper alignment path directly. Otherwise uses CTC forced
    alignment by default (CAPTION_ALIGNER=forced) and falls back
    automatically to Whisper if forced alignment fails or confidence is low.
    """
    words = [w for w in (script_text or "").split() if w]
    if not words:
        return [], {"backend": "empty", "confidence": None}

    live = recognized is None
    mode = get_caption_aligner_mode(aligner_mode)
    fallback_reason: str | None = None

    if live and mode in ("forced", "auto"):
        try:
            from src.forced_alignment import align_with_mms_fa, is_confident

            fa_res = align_with_mms_fa(audio_path, script_text, content_end)
            ok, reason = is_confident(fa_res)
            if ok:
                clipped = _clip_words_to_content(fa_res.words, content_end)
                if clipped:
                    return clipped, {
                        "backend": "forced_alignment",
                        "confidence": fa_res.mean_score,
                        "min_score": fa_res.min_score,
                        "low_confidence_fraction": fa_res.low_confidence_fraction,
                    }
                fallback_reason = "clipped_empty"
            else:
                fallback_reason = reason or "low_confidence"
        except Exception as err:
            fallback_reason = f"{type(err).__name__}: {err}"
        print(
            f"[captions] forced alignment unavailable or low confidence "
            f"({fallback_reason}); falling back to Whisper"
        )

    if silences is None:
        silences = detect_silences(audio_path) if live else []
    rec = list(recognized) if recognized is not None else transcribe_checked(
        audio_path, prompt=script_text, model_size=model_size,
        content_end=content_end, silences=silences,
    )
    if content_end > 0:
        rec = [w for w in rec if float(w["start"]) < content_end]
    aligned = align_script_to_timings(words, rec, silences=silences)
    backend = "whisper_fallback" if fallback_reason else "whisper"
    meta: dict[str, Any] = {"backend": backend, "confidence": None}
    if fallback_reason:
        meta["fallback_reason"] = fallback_reason
    if not aligned:
        return [], meta
    return _clip_words_to_content(aligned, content_end), meta


def timed_script_words(
    audio_path: Path,
    script_text: str,
    content_end: float,
    *,
    model_size: str = DEFAULT_WHISPER_MODEL,
    recognized: Sequence[dict[str, Any]] | None = None,
    silences: Sequence[tuple[float, float]] | None = None,
    aligner_mode: str | None = None,
) -> list[dict[str, Any]]:
    """Align script words to speech. Empty list means 'use the even split'."""
    aligned, _ = timed_script_words_with_meta(
        audio_path, script_text, content_end,
        model_size=model_size,
        recognized=recognized,
        silences=silences,
        aligner_mode=aligner_mode,
    )
    return aligned


def split_override_paragraphs(caption_override: str) -> list[str]:
    """Non-empty newline-separated paragraphs of the caption override."""
    return [
        " ".join(line.split())
        for line in (caption_override or "").splitlines()
        if line.strip()
    ]


def _display_words_for_clip(
    display_words: Sequence[str],
    spoken: Sequence[dict[str, Any]],
    silences: Sequence[tuple[float, float]],
) -> list[dict[str, Any]]:
    """Time one clip's override words on that clip's spoken-word timings."""
    if not display_words or not spoken:
        return []
    mapped = align_script_to_timings(
        display_words,
        [
            {"word": w["word"], "start": w["start"], "end": w["end"]}
            for w in spoken
        ],
        min_anchor_ratio=0.0,
        silences=silences,
    )
    if mapped:
        return mapped
    return _spread_words(
        display_words, float(spoken[0]["start"]), float(spoken[-1]["end"]), silences,
    )


# How far (seconds) a clip's recognized speech may sit outside the clip's
# planned window before the recognition is treated as untrustworthy.
CLIP_WINDOW_TOLERANCE_S = 3.0


def _speech_fits_windows(
    spoken_by_clip: Sequence[Sequence[dict[str, Any]]],
    windows: Sequence[tuple[float, float]],
    tolerance: float = CLIP_WINDOW_TOLERANCE_S,
) -> bool:
    """True when every clip's words land near that clip's planned window.

    Whisper can latch onto its own prompt and echo or skip speech; those
    runs still "match" many common words but put a clip's words many
    seconds away from where the clip actually plays.
    """
    for seg, (w_start, w_end) in zip(spoken_by_clip, windows):
        if not seg:
            return False
        if float(seg[0]["start"]) < w_start - tolerance:
            return False
        if float(seg[-1]["end"]) > w_end + tolerance:
            return False
        if float(seg[0]["start"]) > w_end or float(seg[-1]["end"]) < w_start:
            return False
    return True


def timed_override_words(
    audio_path: Path,
    clip_voiceovers: Sequence[str],
    paragraphs: Sequence[str],
    content_end: float,
    *,
    model_size: str = DEFAULT_WHISPER_MODEL,
    recognized: Sequence[dict[str, Any]] | None = None,
    silences: Sequence[tuple[float, float]] | None = None,
    windows: Sequence[tuple[float, float]] | None = None,
) -> list[dict[str, Any]]:
    """Per-clip override timing: override is display text, the VO is timed.

    Whisper hears what is actually said (the phonetic spellings in each
    clip's voiceover), so the voiceover words are aligned to the audio
    first. Each override paragraph is then mapped onto its own clip's
    spoken-word timings, so a differing word count or spelling in one
    clip cannot shift the captions of any other clip.

    Returns [] (caller falls back to the old whole-override alignment)
    when the paragraph count differs from the clip count, any clip has no
    voiceover, the audio cannot be aligned, or (when `windows` is given)
    the recognized speech does not sit near each clip's planned window.
    """
    if len(paragraphs) != len(clip_voiceovers) or not paragraphs:
        return []
    vo_words = [[w for w in (vo or "").split() if w] for vo in clip_voiceovers]
    if any(not ws for ws in vo_words):
        return []
    flat = [w for ws in vo_words for w in ws]
    live = recognized is None
    rec = list(recognized) if recognized is not None else transcribe_word_timings(
        audio_path, prompt=" ".join(flat), model_size=model_size,
        content_end=content_end,
    )
    if silences is None:
        silences = detect_silences(audio_path) if live else []
    if content_end > 0:
        rec = [w for w in rec if float(w["start"]) < content_end]
    spoken = align_script_to_timings(flat, rec, silences=silences)
    if not spoken:
        return []
    segments: list[list[dict[str, Any]]] = []
    pos = 0
    for ws in vo_words:
        segments.append(spoken[pos:pos + len(ws)])
        pos += len(ws)
    if windows is not None and not _speech_fits_windows(segments, windows):
        print("[captions] per-clip speech timing implausible; using fallback alignment")
        return []
    out: list[dict[str, Any]] = []
    for seg, para in zip(segments, paragraphs):
        out.extend(_display_words_for_clip(para.split(), seg, silences))
    # Keep the combined list monotonic across clip boundaries.
    prev_end = 0.0
    fixed: list[dict[str, Any]] = []
    for w in out:
        start = max(float(w["start"]), prev_end)
        end = max(float(w["end"]), start)
        fixed.append({**w, "start": start, "end": end})
        prev_end = end
    return _clip_words_to_content(fixed, content_end)
