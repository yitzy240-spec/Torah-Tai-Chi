"""CTC forced alignment of a known script directly against stitched audio.

Uses torchaudio's MMS_FA (Meta Massively Multilingual Speech Forced Aligner,
300M wav2vec2 CTC model with uroman character vocabulary and "*" star token).
Runs on CPU with zero paid API cost and handles romanized Hebrew names
(Yaakov, Moshe, Shemot, Hanukkah, Vayechi, etc.) natively because the
vocabulary is character-level Latin rather than an English pronunciation dict.

Heavy ML imports (torch, torchaudio) are lazy so unit tests and CI
environments without PyTorch still import and test the pure logic cleanly.
"""
from __future__ import annotations

import array
import re
import subprocess
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Sequence

MMS_SAMPLE_RATE = 16_000
MIN_MEAN_SCORE = 0.50
MAX_LOW_CONFIDENCE_FRAC = 0.30
LOW_WORD_SCORE_THRESHOLD = 0.30
MIN_WORD_DURATION_S = 0.02

_MMS_BUNDLE_CACHE: tuple[Any, Any, Any] | None = None

_ONES = (
    "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
    "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen",
    "seventeen", "eighteen", "nineteen",
)
_TENS = (
    "", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety",
)
_ORDINAL_IRREGULAR = {
    "one": "first",
    "two": "second",
    "three": "third",
    "five": "fifth",
    "eight": "eighth",
    "nine": "ninth",
    "twelve": "twelfth",
}
_ORDINAL_RE = re.compile(r"^(\d+)(st|nd|rd|th)$", re.IGNORECASE)
_CURRENCY_RE = re.compile(r"^\$(\d+(?:,\d{3})*)(?:\.(\d{1,2}))?$")
_PERCENT_RE = re.compile(r"^(\d+(?:,\d{3})*)(?:\.(\d+))?%$")
_HASH_NUM_RE = re.compile(r"^#(\d+)$")
_INT_RE = re.compile(r"^\d+(?:,\d{3})*$")
_DECIMAL_RE = re.compile(r"^(\d+)\.(\d+)$")
_MMS_ALLOWED_RE = re.compile(r"[^a-z']+")


@dataclass(frozen=True)
class ForcedAlignmentResult:
    """Output of one CTC forced-alignment pass."""

    words: list[dict[str, Any]]
    mean_score: float
    min_score: float
    low_confidence_fraction: float
    duration_s: float
    model_name: str = "mms_fa"


def _int_to_words(n: int) -> list[str]:
    """Convert a non-negative integer (0..999,999) into spoken English words."""
    if n < 0:
        return ["minus", *_int_to_words(-n)]
    if n < 20:
        return [_ONES[n]]
    if n < 100:
        tens, rem = divmod(n, 10)
        return [_TENS[tens]] if rem == 0 else [_TENS[tens], _ONES[rem]]
    if n < 1000:
        hundreds, rem = divmod(n, 100)
        out = [_ONES[hundreds], "hundred"]
        if rem:
            out.extend(_int_to_words(rem))
        return out
    if n < 1_000_000:
        if 1100 <= n <= 1999 or 2010 <= n <= 2099:
            hi, lo = divmod(n, 100)
            if lo == 0:
                return [*_int_to_words(hi), "hundred"]
            if lo < 10:
                return [*_int_to_words(hi), "oh", _ONES[lo]]
            return [*_int_to_words(hi), *_int_to_words(lo)]
        thousands, rem = divmod(n, 1000)
        out = [*_int_to_words(thousands), "thousand"]
        if rem:
            out.extend(_int_to_words(rem))
        return out
    return [_ONES[int(ch)] for ch in str(n)]


def _to_ordinal_words(n: int) -> list[str]:
    words = _int_to_words(n)
    last = words[-1]
    if last in _ORDINAL_IRREGULAR:
        words[-1] = _ORDINAL_IRREGULAR[last]
    elif last.endswith("y"):
        words[-1] = f"{last[:-1]}ieth"
    else:
        words[-1] = f"{last}th"
    return words


def expand_number_token(token: str) -> list[str] | None:
    """Expand numeric/symbolic tokens into spoken words for MMS_FA."""
    cleaned = token.strip(".,!?;:\"()[]{}")
    if not cleaned:
        return None
    if cleaned == "&":
        return ["and"]
    m = _ORDINAL_RE.match(cleaned)
    if m:
        return _to_ordinal_words(int(m.group(1)))
    m = _CURRENCY_RE.match(cleaned)
    if m:
        dollars = int(m.group(1).replace(",", ""))
        out = [*_int_to_words(dollars), "dollar" if dollars == 1 else "dollars"]
        if m.group(2):
            cents = int(m.group(2).ljust(2, "0"))
            if cents:
                out.extend(["and", *_int_to_words(cents), "cent" if cents == 1 else "cents"])
        return out
    m = _PERCENT_RE.match(cleaned)
    if m:
        whole = int(m.group(1).replace(",", ""))
        out = _int_to_words(whole)
        if m.group(2):
            out.append("point")
            out.extend(_ONES[int(d)] for d in m.group(2))
        out.append("percent")
        return out
    m = _HASH_NUM_RE.match(cleaned)
    if m:
        return ["number", *_int_to_words(int(m.group(1)))]
    if _INT_RE.match(cleaned):
        return _int_to_words(int(cleaned.replace(",", "")))
    m = _DECIMAL_RE.match(cleaned)
    if m:
        out = _int_to_words(int(m.group(1)))
        out.append("point")
        out.extend(_ONES[int(d)] for d in m.group(2))
        return out
    return None


def normalize_word_for_mms(word: str) -> list[str]:
    """Normalize one script word into 1+ MMS_FA tokens (a-z, apostrophe, or *).

    Preserves romanized Hebrew names (Yaakov, Moshe, Shemot, Hanukkah,
    Vayechi, etc.), expands numbers/ordinals/symbols, strips diacritics and
    punctuation, and splits hyphenated or slashed compounds into separate
    alignment tokens.
    """
    expanded = expand_number_token(word)
    if expanded is not None:
        return expanded

    text = word.replace("\u2019", "'").replace("\u2018", "'").replace("\u02bc", "'")
    text = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode("ascii")
    text = text.lower()

    raw_parts = re.split(r"[-/\u2013\u2014\s]+", text)
    tokens: list[str] = []
    for part in raw_parts:
        if not part:
            continue
        sub_exp = expand_number_token(part)
        if sub_exp is not None:
            tokens.extend(sub_exp)
            continue
        for chunk in re.findall(r"\d+|[a-z']+", part):
            if chunk.isdigit():
                tokens.extend(_int_to_words(int(chunk)))
            else:
                cleaned = _MMS_ALLOWED_RE.sub("", chunk).strip("'")
                if cleaned:
                    tokens.append(cleaned)

    return tokens if tokens else ["*"]


def build_alignment_transcript(
    script_words: Sequence[str],
    *,
    interleave_star: bool = True,
) -> tuple[list[str], list[tuple[int, int]]]:
    """Build the flat MMS_FA token list and per-word index slices."""
    flat_tokens: list[str] = ["*"]
    word_slices: list[tuple[int, int]] = []
    for word in script_words:
        parts = normalize_word_for_mms(word)
        lo = len(flat_tokens)
        flat_tokens.extend(parts)
        hi = len(flat_tokens)
        word_slices.append((lo, hi))
        if interleave_star:
            flat_tokens.append("*")
    if not interleave_star:
        flat_tokens.append("*")
    return flat_tokens, word_slices


def extract_pcm_16k_mono(
    audio_path: Path,
    *,
    max_duration_s: float | None = None,
    timeout_s: float = 120.0,
) -> tuple[array.array, int]:
    """Decode audio_path to 16kHz mono signed-16-bit PCM using ffmpeg."""
    cmd = ["ffmpeg", "-v", "error", "-i", str(audio_path)]
    if max_duration_s is not None and max_duration_s > 0:
        cmd.extend(["-t", f"{max_duration_s:.3f}"])
    cmd.extend([
        "-vn", "-ac", "1", "-ar", str(MMS_SAMPLE_RATE),
        "-f", "s16le", "pipe:1",
    ])
    proc = subprocess.run(
        cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        check=False, timeout=timeout_s,
    )
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"ffmpeg PCM extract failed (rc={proc.returncode}): {err[:300]}")
    samples = array.array("h")
    samples.frombytes(proc.stdout)
    return samples, MMS_SAMPLE_RATE


def _get_mms_fa_bundle() -> tuple[Any, Any, Any]:
    """Lazy-load and cache torchaudio MMS_FA model, tokenizer, and aligner."""
    global _MMS_BUNDLE_CACHE
    if _MMS_BUNDLE_CACHE is None:
        import torchaudio  # type: ignore[import-not-found]

        bundle = torchaudio.pipelines.MMS_FA
        model = bundle.get_model(with_star=True)
        model.eval()
        tokenizer = bundle.get_tokenizer()
        aligner = bundle.get_aligner()
        _MMS_BUNDLE_CACHE = (model, tokenizer, aligner)
    return _MMS_BUNDLE_CACHE


def map_spans_to_words(
    script_words: Sequence[str],
    word_slices: Sequence[tuple[int, int]],
    token_spans: Sequence[Sequence[Any]],
    frame_duration_s: float,
    *,
    content_end: float | None = None,
) -> tuple[list[dict[str, Any]], list[float]]:
    """Map MMS_FA token spans back to original script words with interpolation."""
    n = len(script_words)
    raw: list[dict[str, Any] | None] = [None] * n
    scores: list[float] = []

    for i, (word, (lo, hi)) in enumerate(zip(script_words, word_slices)):
        spans: list[Any] = []
        for idx in range(lo, hi):
            if idx < len(token_spans):
                spans.extend(token_spans[idx])
        if not spans:
            continue
        start_s = float(spans[0].start) * frame_duration_s
        end_s = float(spans[-1].end) * frame_duration_s
        if content_end is not None and content_end > 0:
            start_s = max(0.0, min(start_s, content_end))
            end_s = max(start_s, min(end_s, content_end))
        if end_s - start_s < MIN_WORD_DURATION_S:
            end_s = start_s + MIN_WORD_DURATION_S
            if content_end is not None and content_end > 0:
                end_s = min(end_s, content_end)
        total_frames = sum(max(1, int(s.end) - int(s.start)) for s in spans)
        score = sum(
            float(s.score) * max(1, int(s.end) - int(s.start)) for s in spans
        ) / total_frames
        scores.append(score)
        raw[i] = {
            "word": word,
            "start": round(start_s, 3),
            "end": round(end_s, 3),
            "score": round(score, 3),
        }

    i = 0
    while i < n:
        if raw[i] is not None:
            i += 1
            continue
        j = i
        while j < n and raw[j] is None:
            j += 1
        prev_end = float(raw[i - 1]["end"]) if i > 0 and raw[i - 1] is not None else 0.0
        if j < n and raw[j] is not None:
            next_start = float(raw[j]["start"])
        elif content_end is not None and content_end > prev_end:
            next_start = float(content_end)
        else:
            next_start = prev_end + 0.15 * (j - i)
        if next_start <= prev_end:
            next_start = prev_end + MIN_WORD_DURATION_S * (j - i)
        step = (next_start - prev_end) / (j - i)
        for k in range(i, j):
            st = prev_end + (k - i) * step
            en = prev_end + (k - i + 1) * step
            raw[k] = {
                "word": script_words[k],
                "start": round(st, 3),
                "end": round(max(st + MIN_WORD_DURATION_S, en), 3),
                "score": 0.0,
            }
            scores.append(0.0)
        i = j

    words = [w for w in raw if w is not None]
    return words, scores


def is_confident(
    result: ForcedAlignmentResult,
    *,
    min_mean_score: float = MIN_MEAN_SCORE,
    max_low_conf_frac: float = MAX_LOW_CONFIDENCE_FRAC,
) -> tuple[bool, str | None]:
    """Decide whether a forced-alignment pass is trustworthy enough to use."""
    if not result.words:
        return False, "empty_alignment"
    if result.mean_score < min_mean_score:
        return False, f"low_mean_score ({result.mean_score:.3f} < {min_mean_score:.2f})"
    if result.low_confidence_fraction > max_low_conf_frac:
        return False, (
            f"high_low_conf_fraction "
            f"({result.low_confidence_fraction:.2%} > {max_low_conf_frac:.0%})"
        )
    return True, None


def align_with_mms_fa(
    audio_path: Path,
    script_text: str,
    content_end: float | None = None,
    *,
    interleave_star: bool = True,
    model_bundle: tuple[Any, Any, Any] | None = None,
) -> ForcedAlignmentResult:
    """Align script_text directly to audio_path with torchaudio MMS_FA."""
    script_words = script_text.split()
    if not script_words:
        return ForcedAlignmentResult(
            words=[], mean_score=0.0, min_score=0.0,
            low_confidence_fraction=1.0, duration_s=0.0,
        )

    import torch  # type: ignore[import-not-found]

    samples, sr = extract_pcm_16k_mono(audio_path, max_duration_s=content_end)
    if len(samples) == 0:
        return ForcedAlignmentResult(
            words=[], mean_score=0.0, min_score=0.0,
            low_confidence_fraction=1.0, duration_s=0.0,
        )

    duration_s = len(samples) / float(sr)
    waveform = torch.tensor(samples, dtype=torch.float32).unsqueeze(0) / 32768.0

    model, tokenizer, aligner = model_bundle if model_bundle is not None else _get_mms_fa_bundle()
    with torch.inference_mode():
        emission, _ = model(waveform)

    frame_duration_s = waveform.size(1) / float(emission.size(1)) / float(sr)
    flat_tokens, word_slices = build_alignment_transcript(
        script_words, interleave_star=interleave_star,
    )
    tokens = tokenizer(flat_tokens)
    token_spans = aligner(emission[0], tokens)

    effective_end = content_end if (content_end is not None and content_end > 0) else duration_s
    words, scores = map_spans_to_words(
        script_words, word_slices, token_spans, frame_duration_s,
        content_end=effective_end,
    )
    if not scores:
        mean_score = 0.0
        min_score = 0.0
        low_frac = 1.0
    else:
        mean_score = sum(scores) / len(scores)
        min_score = min(scores)
        low_frac = sum(1 for s in scores if s < LOW_WORD_SCORE_THRESHOLD) / len(scores)

    return ForcedAlignmentResult(
        words=words,
        mean_score=round(mean_score, 4),
        min_score=round(min_score, 4),
        low_confidence_fraction=round(low_frac, 4),
        duration_s=round(duration_s, 3),
    )
