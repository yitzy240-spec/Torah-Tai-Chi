"""Shemot (Dec 30, 2026): one big caption at ~29.5s, then nothing for ~5s.

Primed with the script, Whisper repeated part of "in the holy Temple,
where the priests had..." and stamped the repeat with zero-length words
all at 30.09s. Script words anchored to those stamps were squeezed into
0.05s slots, and the minimum-duration polish merged the sentence into one
5-line caption from 29.53s to ~30.7s. Nothing was captioned until
"In Tai Chi," at 35.4s, although the sentence is spoken until ~34.6s.
"""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from src import caption_timing
from src.caption_timing import drop_collapsed_words
from src.on_screen_overlay import (
    ClipTranscript,
    caption_cues_for_clips,
    hook_cue,
    resolve_timed_words,
    suppress_captions_during_hook,
)

FIXTURES = Path(__file__).parent / "fixtures"
FIXTURE = json.loads((FIXTURES / "shemot_caption_timing.json").read_text())
SILENCES = [tuple(s) for s in FIXTURE["silences"]]
END = FIXTURE["content_end"]
MAX_WORDS = 6  # normal cues are 2-5 words


def _shown(monkeypatch, primed, unprimed=None):
    unprimed = FIXTURE["recognized_unprimed"] if unprimed is None else unprimed

    def fake(audio, *, prompt="", model_size="base", content_end=None):
        return [dict(w) for w in (primed if prompt else unprimed)]

    monkeypatch.setattr(caption_timing, "transcribe_word_timings", fake)
    monkeypatch.setattr(caption_timing, "detect_silences", lambda *_a, **_k: SILENCES)
    clips = [ClipTranscript(**c) for c in FIXTURE["clips"]]
    words = resolve_timed_words("unused.mp4", clips, FIXTURE["caption_override"], END)
    cues = caption_cues_for_clips(
        clips, END, caption_override=FIXTURE["caption_override"], timed_words=words,
    )
    hook = hook_cue(FIXTURE["hook_text"], END)
    return words, suppress_captions_during_hook(cues, hook["end"], FIXTURE["hook_text"])


def _fully_collapsed_primed():
    """The burned video: the whole repeated tail was stamped at 30.09s."""
    out = []
    for w in FIXTURE["recognized_primed"]:
        w = dict(w)
        if 31.0 <= float(w["start"]) < 34.7:
            w["start"] = w["end"] = 30.09
        out.append(w)
    return out


def _check_temple_sentence(words, cues):
    mid = [c for c in cues if 26.0 < c["start"] < 36.0]
    for c in mid:
        assert len(c["text"].split()) <= MAX_WORDS, c
    ti = next(i for i, w in enumerate(words) if w["word"].startswith("Temple"))
    temple = words[ti]
    feet = next(w for w in words[ti:] if w["word"].startswith("feet"))
    # "feet." is spoken until ~34.6s; it must not be stamped near 30s.
    assert feet["end"] == pytest.approx(34.6, abs=0.3)
    assert temple["start"] == pytest.approx(30.1, abs=0.3)
    # No caption gap over 1s between "in the holy" (29.5s) and "In Tai Chi".
    span = [c for c in cues if 29.0 <= c["start"] < 35.4]
    for a, b in zip(span, span[1:]):
        assert b["start"] - a["end"] <= 1.0, (a, b)
    assert span[-1]["end"] >= 34.3


def test_fixture_has_the_collapsed_repeat():
    zero = [
        w for w in FIXTURE["recognized_primed"]
        if w["end"] - w["start"] <= 0.01 and w["word"].strip(" .,?")
    ]
    assert len(zero) == 8
    assert all(abs(w["start"] - 30.09) < 0.01 for w in zero)


def test_shemot_real_timings_do_not_squeeze_temple_words(monkeypatch):
    words, cues = _shown(monkeypatch, FIXTURE["recognized_primed"])
    _check_temple_sentence(words, cues)
    squeezed = [
        w for w in words
        if 29.0 < w["start"] < 35.0 and w["end"] - w["start"] <= 0.051
    ]
    assert squeezed == []


def test_shemot_fully_collapsed_repeat_matches_burned_video(monkeypatch):
    # Before the fix this produced one cue:
    # 29.53-30.69 "in the holy Temple, where the priests had to perform
    # their services with bare feet." then nothing until 35.43.
    words, cues = _shown(monkeypatch, _fully_collapsed_primed())
    _check_temple_sentence(words, cues)
    assert not any(len(c["text"].split()) > MAX_WORDS for c in cues)


def test_drop_collapsed_words_keeps_real_and_punctuation_tokens():
    rec = [
        {"word": "holy", "start": 29.89, "end": 30.09},
        {"word": "Temple,", "start": 30.09, "end": 30.09},
        {"word": ".", "start": 30.09, "end": 30.09},
        {"word": "temple,", "start": 30.09, "end": 30.69},
    ]
    assert [w["word"] for w in drop_collapsed_words(rec)] == ["holy", ".", "temple,"]


def test_other_videos_without_collapsed_words_are_unchanged(monkeypatch):
    for name in ("vayechi_caption_timing.json", "mikeitz_caption_timing.json"):
        path = FIXTURES / name
        if not path.exists():
            continue
        fx = json.loads(path.read_text())
        for key in ("recognized_primed", "recognized_unprimed"):
            assert drop_collapsed_words(fx[key]) == fx[key], (name, key)
