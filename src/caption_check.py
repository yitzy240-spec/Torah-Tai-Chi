"""Automatic post-stitch caption quality checker.

Runs after caption timing and cue grouping on every stitch (zero paid API
cost, pure Python + ffmpeg PCM energy VAD). Flags:
  1. cue_over_word_limit   - a cue exceeds the word limit
  2. speech_gap            - >1s gap between cues while speech continues
  3. zero_duration_word    - zero or near-zero word durations / collapsed words
  4. repeated_words        - hook-tail repeats or unexpected duplicate runs vs script
  5. caption_speech_offset - cues off by >0.5s against audio energy/VAD

The returned report is compact JSON suitable for storing inside
videos.stitch_settings["caption_check"] and execution_events.details without
requiring any database schema migration.
"""
from __future__ import annotations

import math
import re
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Sequence

from src.forced_alignment import extract_pcm_16k_mono

DEFAULT_MAX_CUE_WORDS = 6
DEFAULT_MAX_SPEECH_GAP_S = 1.0
DEFAULT_MIN_VOICED_IN_GAP_S = 0.50
DEFAULT_MIN_WORD_DURATION_S = 0.015
DEFAULT_MAX_SPEECH_OFFSET_S = 0.50
MAX_STORED_ISSUES = 25

_NORM_RE = re.compile(r"[^a-z0-9]+")


def _norm_tokens(text: str) -> list[str]:
    out: list[str] = []
    for raw in text.split():
        tok = _NORM_RE.sub("", raw.lower())
        if tok:
            out.append(tok)
    return out


def detect_speech_segments(
    audio_path: Path,
    *,
    max_duration_s: float | None = None,
    frame_ms: int = 20,
    min_speech_s: float = 0.08,
    merge_gap_s: float = 0.20,
) -> list[tuple[float, float]]:
    """Simple energy-based VAD over 16kHz mono PCM decoded via ffmpeg.

    Computes per-frame RMS energy and uses an adaptive threshold relative to
    the audio's 10th-percentile noise floor and 90th-percentile speech level.
    Returns merged (start_s, end_s) voiced speech intervals.
    """
    samples, sr = extract_pcm_16k_mono(audio_path, max_duration_s=max_duration_s)
    if not samples:
        return []

    frame_len = max(1, int(sr * frame_ms / 1000))
    n_frames = len(samples) // frame_len
    if n_frames == 0:
        return []

    rms_vals: list[float] = []
    for idx in range(n_frames):
        base = idx * frame_len
        chunk = samples[base : base + frame_len]
        sq_sum = 0.0
        for s in chunk:
            sq_sum += float(s) * float(s)
        rms = math.sqrt(sq_sum / frame_len) / 32768.0
        rms_vals.append(rms)

    sorted_rms = sorted(rms_vals)
    p10 = sorted_rms[int(0.10 * (n_frames - 1))]
    p90 = sorted_rms[int(0.90 * (n_frames - 1))]
    if p90 <= 1e-4:
        return []
    # Adaptive threshold: above noise floor, ~12% of speech energy.
    threshold = max(0.008, p10 * 2.5, p90 * 0.12)

    frame_s = frame_len / float(sr)
    raw_segs: list[tuple[float, float]] = []
    in_speech = False
    seg_start = 0.0
    for idx, rms in enumerate(rms_vals):
        t = idx * frame_s
        if rms >= threshold:
            if not in_speech:
                in_speech = True
                seg_start = t
        else:
            if in_speech:
                raw_segs.append((seg_start, t))
                in_speech = False
    if in_speech:
        raw_segs.append((seg_start, n_frames * frame_s))

    if not raw_segs:
        return []

    # Merge short intra-word/inter-word pauses.
    merged: list[tuple[float, float]] = [raw_segs[0]]
    for st, en in raw_segs[1:]:
        prev_st, prev_en = merged[-1]
        if st - prev_en <= merge_gap_s:
            merged[-1] = (prev_st, en)
        else:
            merged.append((st, en))

    return [(round(st, 3), round(en, 3)) for st, en in merged if en - st >= min_speech_s]


def _voiced_overlap_s(
    start_s: float,
    end_s: float,
    speech_segments: Sequence[tuple[float, float]],
) -> float:
    if end_s <= start_s:
        return 0.0
    total = 0.0
    for s_st, s_en in speech_segments:
        if s_en <= start_s:
            continue
        if s_st >= end_s:
            break
        total += min(end_s, s_en) - max(start_s, s_st)
    return total


def _cue_speech_offset_s(
    cue_start: float,
    cue_end: float,
    speech_segments: Sequence[tuple[float, float]],
) -> float:
    """Distance (seconds) between a cue and voiced speech.

    If the cue overlaps voiced speech, returns how much leading silence sits
    inside the cue before speech actually starts (0.0 when speech is active
    at cue_start). If the cue sits completely in silence, returns the
    distance from the cue interval to the nearest speech segment.
    """
    if not speech_segments:
        return 0.0

    overlapping: list[tuple[float, float]] = []
    min_dist = float("inf")
    for s_st, s_en in speech_segments:
        if s_en > cue_start and s_st < cue_end:
            overlapping.append((s_st, s_en))
        else:
            if s_en <= cue_start:
                min_dist = min(min_dist, cue_start - s_en)
            else:
                min_dist = min(min_dist, s_st - cue_end)

    if overlapping:
        first_voiced_in_cue = max(cue_start, overlapping[0][0])
        return max(0.0, first_voiced_in_cue - cue_start)

    return 0.0 if math.isinf(min_dist) else min_dist


def _check_word_limits(
    cues: Sequence[dict[str, Any]],
    max_cue_words: int,
) -> list[dict[str, Any]]:
    issues: list[dict[str, Any]] = []
    for idx, cue in enumerate(cues):
        words = str(cue.get("text") or "").split()
        if len(words) > max_cue_words:
            issues.append({
                "code": "cue_over_word_limit",
                "severity": "warn",
                "start_s": round(float(cue.get("start", 0.0)), 3),
                "end_s": round(float(cue.get("end", 0.0)), 3),
                "message": (
                    f"Cue #{idx + 1} has {len(words)} words (limit {max_cue_words}): "
                    f"'{str(cue.get('text', ''))[:60]}'"
                ),
                "details": {"cue_index": idx, "word_count": len(words), "limit": max_cue_words},
            })
    return issues


def _check_zero_duration_words(
    timed_words: Sequence[dict[str, Any]] | None,
    min_word_duration_s: float,
) -> list[dict[str, Any]]:
    if not timed_words:
        return []
    issues: list[dict[str, Any]] = []
    collapsed_run: list[dict[str, Any]] = []

    def flush_run() -> None:
        nonlocal collapsed_run
        if not collapsed_run:
            return
        st = float(collapsed_run[0].get("start", 0.0))
        en = float(collapsed_run[-1].get("end", st))
        sample = " ".join(str(w.get("word", "")) for w in collapsed_run[:6])
        issues.append({
            "code": "zero_duration_word",
            "severity": "error" if len(collapsed_run) >= 3 else "warn",
            "start_s": round(st, 3),
            "end_s": round(en, 3),
            "message": (
                f"{len(collapsed_run)} zero/near-zero duration word(s) at {st:.2f}s: '{sample}'"
            ),
            "details": {"count": len(collapsed_run), "sample": sample},
        })
        collapsed_run = []

    for idx, w in enumerate(timed_words):
        st = float(w.get("start", 0.0))
        en = float(w.get("end", st))
        dur = en - st
        same_as_prev = (
            idx > 0 and abs(st - float(timed_words[idx - 1].get("start", -1.0))) <= 0.01
        )
        if dur <= min_word_duration_s or same_as_prev:
            if collapsed_run and st - float(collapsed_run[-1].get("end", st)) > 0.25:
                flush_run()
            collapsed_run.append(w)
        else:
            flush_run()
    flush_run()
    return issues


def _hook_spoken_end_s(
    hook_cue: dict[str, Any] | None,
    timed_words: Sequence[dict[str, Any]] | None,
) -> float:
    if not hook_cue:
        return 0.0
    hk_end = float(hook_cue.get("end", 0.0))
    if not timed_words:
        return hk_end
    hk_tokens = _norm_tokens(str(hook_cue.get("text") or ""))
    if not hk_tokens:
        return hk_end
    # Match opening timed_words against hook tokens so intentional hook-tail
    # suppression (when the speaker finishes the hook sentence slightly past 3s)
    # is not falsely flagged as a missing-caption speech gap.
    matched_end = hk_end
    ti = 0
    for w in timed_words[: len(hk_tokens) + 3]:
        w_toks = _norm_tokens(str(w.get("word") or ""))
        if not w_toks:
            continue
        if ti + len(w_toks) <= len(hk_tokens) and hk_tokens[ti : ti + len(w_toks)] == w_toks:
            ti += len(w_toks)
            matched_end = max(matched_end, float(w.get("end", hk_end)))
            if ti == len(hk_tokens):
                break
        elif ti > 0:
            break
    return matched_end


def _check_speech_gaps(
    cues: Sequence[dict[str, Any]],
    speech_segments: Sequence[tuple[float, float]],
    *,
    hook_cue: dict[str, Any] | None,
    timed_words: Sequence[dict[str, Any]] | None = None,
    max_speech_gap_s: float,
    min_voiced_in_gap_s: float,
) -> list[dict[str, Any]]:
    if not cues or not speech_segments:
        return []
    issues: list[dict[str, Any]] = []
    windows: list[tuple[float, float, str]] = []
    if hook_cue is not None:
        hk_end = _hook_spoken_end_s(hook_cue, timed_words)
        first_start = float(cues[0].get("start", 0.0))
        if first_start - hk_end > max_speech_gap_s:
            windows.append((hk_end, first_start, "after hook"))
    for i in range(len(cues) - 1):
        prev_end = float(cues[i].get("end", 0.0))
        next_start = float(cues[i + 1].get("start", 0.0))
        if next_start - prev_end > max_speech_gap_s:
            windows.append((prev_end, next_start, f"between cue #{i + 1} and #{i + 2}"))

    for gap_st, gap_en, label in windows:
        voiced = _voiced_overlap_s(gap_st, gap_en, speech_segments)
        if voiced >= min_voiced_in_gap_s:
            issues.append({
                "code": "speech_gap",
                "severity": "error" if voiced >= 1.0 else "warn",
                "start_s": round(gap_st, 3),
                "end_s": round(gap_en, 3),
                "message": (
                    f"{gap_en - gap_st:.2f}s caption gap {label} "
                    f"with {voiced:.2f}s of active speech"
                ),
                "details": {"gap_s": round(gap_en - gap_st, 3), "voiced_s": round(voiced, 3)},
            })
    return issues


def _check_repeated_words(
    cues: Sequence[dict[str, Any]],
    *,
    script_text: str,
    hook_cue: dict[str, Any] | None,
) -> list[dict[str, Any]]:
    issues: list[dict[str, Any]] = []
    script_tokens = _norm_tokens(script_text)

    # 1. Hook-tail repeat check: first body cue repeats trailing words of hook.
    if hook_cue and cues:
        hook_tokens = _norm_tokens(str(hook_cue.get("text") or ""))
        first_tokens = _norm_tokens(str(cues[0].get("text") or ""))
        max_k = min(len(hook_tokens), len(first_tokens), 6)
        overlap_k = 0
        for k in range(max_k, 1, -1):
            if hook_tokens[-k:] == first_tokens[:k]:
                overlap_k = k
                break
        if overlap_k >= 2:
            phrase = " ".join(first_tokens[:overlap_k])
            # Only flag if the script itself does not repeat that phrase right there.
            script_has_double = False
            for idx in range(len(script_tokens) - 2 * overlap_k + 1):
                if script_tokens[idx : idx + overlap_k] == first_tokens[:overlap_k] and (
                    script_tokens[idx + overlap_k : idx + 2 * overlap_k] == first_tokens[:overlap_k]
                ):
                    script_has_double = True
                    break
            if not script_has_double:
                issues.append({
                    "code": "repeated_words",
                    "severity": "error",
                    "start_s": round(float(cues[0].get("start", 0.0)), 3),
                    "end_s": round(float(cues[0].get("end", 0.0)), 3),
                    "message": f"Hook tail repeated in first caption cue: '{phrase}'",
                    "details": {"kind": "hook_tail_repeat", "phrase": phrase},
                })

    # 2. General duplicate trigram/bigram check vs script.
    if not script_tokens:
        return issues
    cue_tokens: list[tuple[str, float]] = []
    for cue in cues:
        st = float(cue.get("start", 0.0))
        for tok in _norm_tokens(str(cue.get("text") or "")):
            cue_tokens.append((tok, st))

    if len(cue_tokens) < 4:
        return issues

    script_trigrams = Counter(
        tuple(script_tokens[i : i + 3]) for i in range(max(0, len(script_tokens) - 2))
    )
    seen_trigrams: Counter[tuple[str, str, str]] = Counter()
    flagged_phrases: set[str] = set()
    for i in range(len(cue_tokens) - 2):
        tri = (cue_tokens[i][0], cue_tokens[i + 1][0], cue_tokens[i + 2][0])
        seen_trigrams[tri] += 1
        if seen_trigrams[tri] > max(1, script_trigrams[tri]):
            phrase = " ".join(tri)
            if phrase not in flagged_phrases:
                flagged_phrases.add(phrase)
                st = cue_tokens[i][1]
                issues.append({
                    "code": "repeated_words",
                    "severity": "warn",
                    "start_s": round(st, 3),
                    "end_s": round(st, 3),
                    "message": f"Repeated phrase not in script: '{phrase}'",
                    "details": {"kind": "duplicate_phrase", "phrase": phrase},
                })
    return issues


def _check_speech_offsets(
    cues: Sequence[dict[str, Any]],
    speech_segments: Sequence[tuple[float, float]],
    *,
    max_speech_offset_s: float,
) -> tuple[list[dict[str, Any]], float]:
    if not cues or not speech_segments:
        return [], 0.0
    issues: list[dict[str, Any]] = []
    max_offset = 0.0
    for idx, cue in enumerate(cues):
        st = float(cue.get("start", 0.0))
        en = float(cue.get("end", st))
        offset = _cue_speech_offset_s(st, en, speech_segments)
        if offset > max_offset:
            max_offset = offset
        if offset > max_speech_offset_s:
            issues.append({
                "code": "caption_speech_offset",
                "severity": "error" if offset >= 1.0 else "warn",
                "start_s": round(st, 3),
                "end_s": round(en, 3),
                "message": (
                    f"Cue #{idx + 1} off from speech by {offset:.2f}s at {st:.2f}s: "
                    f"'{str(cue.get('text', ''))[:50]}'"
                ),
                "details": {"cue_index": idx, "offset_s": round(offset, 3)},
            })
    return issues, round(max_offset, 3)


def check_captions(
    cues: Sequence[dict[str, Any]],
    *,
    script_text: str,
    hook_cue: dict[str, Any] | None = None,
    timed_words: Sequence[dict[str, Any]] | None = None,
    speech_segments: Sequence[tuple[float, float]] | None = None,
    audio_path: Path | None = None,
    content_end: float | None = None,
    max_cue_words: int = DEFAULT_MAX_CUE_WORDS,
    max_speech_gap_s: float = DEFAULT_MAX_SPEECH_GAP_S,
    min_voiced_in_gap_s: float = DEFAULT_MIN_VOICED_IN_GAP_S,
    min_word_duration_s: float = DEFAULT_MIN_WORD_DURATION_S,
    max_speech_offset_s: float = DEFAULT_MAX_SPEECH_OFFSET_S,
    backend: str = "unknown",
    confidence: float | None = None,
) -> dict[str, Any]:
    """Run all automatic caption quality checks and return a compact JSON report."""
    segs = list(speech_segments) if speech_segments is not None else []
    if speech_segments is None and audio_path is not None:
        try:
            segs = detect_speech_segments(audio_path, max_duration_s=content_end)
        except Exception as err:
            print(f"[caption-check] VAD failed ({type(err).__name__}: {err}); skipping VAD checks")
            segs = []

    issues: list[dict[str, Any]] = []
    issues.extend(_check_word_limits(cues, max_cue_words))
    issues.extend(_check_zero_duration_words(timed_words, min_word_duration_s))
    issues.extend(_check_speech_gaps(
        cues, segs,
        hook_cue=hook_cue,
        timed_words=timed_words,
        max_speech_gap_s=max_speech_gap_s,
        min_voiced_in_gap_s=min_voiced_in_gap_s,
    ))
    issues.extend(_check_repeated_words(cues, script_text=script_text, hook_cue=hook_cue))
    offset_issues, max_offset_s = _check_speech_offsets(
        cues, segs, max_speech_offset_s=max_speech_offset_s,
    )
    issues.extend(offset_issues)

    return {
        "ok": len(issues) == 0,
        "backend": backend,
        "confidence": round(float(confidence), 4) if confidence is not None else None,
        "issue_count": len(issues),
        "max_cue_offset_s": max_offset_s,
        "issues": issues[:MAX_STORED_ISSUES],
        "checked_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
    }
