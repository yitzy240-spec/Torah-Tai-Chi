"""Unit tests for CTC forced alignment wrapper and Whisper fallback."""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import pytest

from src import caption_timing, forced_alignment
from src.forced_alignment import (
    ForcedAlignmentResult,
    build_alignment_transcript,
    expand_number_token,
    is_confident,
    map_spans_to_words,
    normalize_word_for_mms,
)
from src.on_screen_overlay import ClipTranscript, resolve_timed_words_with_meta


@dataclass
class _FakeSpan:
    token: int
    start: int
    end: int
    score: float


@pytest.mark.parametrize(
    ("token", "expected"),
    [
        ("7", ["seven"]),
        ("24", ["twenty", "four"]),
        ("613", ["six", "hundred", "thirteen"]),
        ("1st", ["first"]),
        ("2nd", ["second"]),
        ("3rd", ["third"]),
        ("21st", ["twenty", "first"]),
        ("1948", ["nineteen", "forty", "eight"]),
        ("2026", ["twenty", "twenty", "six"]),
        ("$5", ["five", "dollars"]),
        ("100%", ["one", "hundred", "percent"]),
        ("&", ["and"]),
        ("#1", ["number", "one"]),
    ],
)
def test_expand_number_token(token: str, expected: list[str]):
    assert expand_number_token(token) == expected


@pytest.mark.parametrize(
    ("word", "expected"),
    [
        ("Yaakov", ["yaakov"]),
        ("Moshe,", ["moshe"]),
        ("Hanukkah?", ["hanukkah"]),
        ("Chanukah!", ["chanukah"]),
        ("Vayechi", ["vayechi"]),
        ("Shemot.", ["shemot"]),
        ("Mosh\u00e9", ["moshe"]),
        ("week\u2019s", ["week's"]),
        ("self-control", ["self", "control"]),
        ("twenty-four", ["twenty", "four"]),
        ("24", ["twenty", "four"]),
        ("\u2014", ["*"]),
    ],
)
def test_normalize_word_for_mms(word: str, expected: list[str]):
    assert normalize_word_for_mms(word) == expected


def test_build_alignment_transcript_maps_multi_token_words():
    words = ["Yaakov", "had", "12", "sons."]
    flat, slices = build_alignment_transcript(words, interleave_star=True)
    assert flat[0] == "*"
    assert flat[-1] == "*"
    assert flat[slices[0][0] : slices[0][1]] == ["yaakov"]
    assert flat[slices[2][0] : slices[2][1]] == ["twelve"]
    assert flat[slices[3][0] : slices[3][1]] == ["sons"]


def test_map_spans_to_words_interpolates_skipped_words_and_merges_numbers():
    script_words = ["At", "24", "years,", "Moshe", "stood."]
    flat, slices = build_alignment_transcript(script_words, interleave_star=False)
    # Frame duration 0.02s (50 fps).
    token_spans: list[list[_FakeSpan]] = [[] for _ in flat]
    # "At" -> index 1
    token_spans[slices[0][0]] = [_FakeSpan(1, 10, 20, 0.95)]
    # "24" -> ["twenty", "four"] at slices[1]
    token_spans[slices[1][0]] = [_FakeSpan(2, 25, 40, 0.90)]
    token_spans[slices[1][0] + 1] = [_FakeSpan(3, 42, 55, 0.80)]
    # "years," skipped (empty span list) -> must interpolate between 55*0.02=1.10 and 80*0.02=1.60
    token_spans[slices[3][0]] = [_FakeSpan(4, 80, 100, 0.92)]
    token_spans[slices[4][0]] = [_FakeSpan(5, 105, 125, 0.96)]

    words, scores = map_spans_to_words(script_words, slices, token_spans, 0.02, content_end=5.0)
    assert [w["word"] for w in words] == script_words
    # "24" spans from frame 25 (0.50s) to frame 55 (1.10s)
    assert words[1]["start"] == pytest.approx(0.50, abs=1e-3)
    assert words[1]["end"] == pytest.approx(1.10, abs=1e-3)
    # Skipped word "years," interpolated cleanly between 1.10 and 1.60
    assert words[2]["start"] == pytest.approx(1.10, abs=1e-3)
    assert words[2]["end"] == pytest.approx(1.60, abs=1e-3)
    assert all(w["end"] > w["start"] for w in words)
    assert len(scores) == len(script_words)


def test_is_confident_thresholds():
    good = ForcedAlignmentResult(
        words=[{"word": "hi", "start": 0.1, "end": 0.3, "score": 0.9}],
        mean_score=0.90, min_score=0.70, low_confidence_fraction=0.0, duration_s=1.0,
    )
    assert is_confident(good) == (True, None)

    low_mean = ForcedAlignmentResult(
        words=[{"word": "hi", "start": 0.1, "end": 0.3, "score": 0.3}],
        mean_score=0.35, min_score=0.10, low_confidence_fraction=0.10, duration_s=1.0,
    )
    ok, reason = is_confident(low_mean)
    assert not ok and reason and "low_mean_score" in reason

    high_low_frac = ForcedAlignmentResult(
        words=[{"word": "hi", "start": 0.1, "end": 0.3, "score": 0.6}],
        mean_score=0.65, min_score=0.05, low_confidence_fraction=0.45, duration_s=1.0,
    )
    ok2, reason2 = is_confident(high_low_frac)
    assert not ok2 and reason2 and "high_low_conf_fraction" in reason2


def test_caption_aligner_env_toggle(monkeypatch):
    monkeypatch.delenv("CAPTION_ALIGNER", raising=False)
    assert caption_timing.get_caption_aligner_mode() == "forced"
    monkeypatch.setenv("CAPTION_ALIGNER", "whisper")
    assert caption_timing.get_caption_aligner_mode() == "whisper"
    monkeypatch.setenv("CAPTION_ALIGNER", "AUTO")
    assert caption_timing.get_caption_aligner_mode() == "auto"
    monkeypatch.setenv("CAPTION_ALIGNER", "bogus")
    assert caption_timing.get_caption_aligner_mode() == "forced"


def test_timed_script_words_falls_back_to_whisper_on_low_confidence(monkeypatch):
    def fake_low_fa(audio_path, script_text, content_end):
        return ForcedAlignmentResult(
            words=[{"word": "hello", "start": 0.1, "end": 0.3, "score": 0.2}],
            mean_score=0.20, min_score=0.10, low_confidence_fraction=0.80, duration_s=2.0,
        )

    def fake_whisper(audio_path, *, prompt, model_size, content_end, silences=None):
        return [
            {"word": "Hello", "start": 0.2, "end": 0.6},
            {"word": "Yaakov", "start": 0.7, "end": 1.2},
        ]

    monkeypatch.setattr(forced_alignment, "align_with_mms_fa", fake_low_fa)
    monkeypatch.setattr(caption_timing, "transcribe_checked", fake_whisper)
    monkeypatch.setattr(caption_timing, "detect_silences", lambda _p: [])

    words, meta = caption_timing.timed_script_words_with_meta(
        Path("fake.mp4"), "Hello Yaakov", 3.0, aligner_mode="forced",
    )
    assert len(words) == 2
    assert meta["backend"] == "whisper_fallback"
    assert "low_mean_score" in meta["fallback_reason"]


def test_resolve_timed_words_uses_forced_alignment_when_confident(monkeypatch):
    def fake_good_fa(audio_path, script_text, content_end):
        return ForcedAlignmentResult(
            words=[
                {"word": "Hello", "start": 0.1, "end": 0.4, "score": 0.96},
                {"word": "Moshe", "start": 0.5, "end": 0.9, "score": 0.94},
            ],
            mean_score=0.95, min_score=0.94, low_confidence_fraction=0.0, duration_s=2.0,
        )

    whisper_called = []
    monkeypatch.setattr(forced_alignment, "align_with_mms_fa", fake_good_fa)
    monkeypatch.setattr(
        caption_timing, "transcribe_checked",
        lambda *a, **kw: whisper_called.append(True) or [],
    )

    clips = [ClipTranscript(index=0, voiceover="Hello Moshe", duration_s=2.0)]
    words, meta = resolve_timed_words_with_meta(
        Path("fake.mp4"), clips, "", 2.0, aligner_mode="forced",
    )
    assert not whisper_called
    assert meta["backend"] == "forced_alignment"
    assert meta["confidence"] == pytest.approx(0.95)
    assert [w["word"] for w in words] == ["Hello", "Moshe"]
