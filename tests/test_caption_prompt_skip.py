"""Whisper primed with the script skipped Mikeitz's first 30s (Dec 9, 2026).

The primed pass returned a few "." tokens and no words until 29.8s, so
every caption before that was squeezed in late (Pharaoh at 6.9s instead
of 3.1s). The fix re-runs Whisper unprimed when the primed pass leaves a
long stretch of voiced audio unheard.
"""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from src import caption_timing
from src.caption_timing import longest_unheard_speech, transcribe_checked
from src.on_screen_overlay import (
    ClipTranscript,
    caption_cues_for_clips,
    hook_cue,
    resolve_timed_words,
    suppress_captions_during_hook,
)

FIXTURE = json.loads(
    (Path(__file__).parent / "fixtures" / "mikeitz_caption_timing.json").read_text()
)
SILENCES = [tuple(s) for s in FIXTURE["silences"]]
END = FIXTURE["content_end"]


def _fake_whisper(calls):
    def fake(audio, *, prompt="", model_size="base", content_end=None):
        calls.append(bool(prompt))
        key = "recognized_primed" if prompt else "recognized_unprimed"
        return [dict(w) for w in FIXTURE[key]]
    return fake


def _cues(monkeypatch):
    calls: list[bool] = []
    monkeypatch.setattr(caption_timing, "transcribe_word_timings", _fake_whisper(calls))
    monkeypatch.setattr(caption_timing, "detect_silences", lambda *_a, **_k: SILENCES)
    clips = [ClipTranscript(**c) for c in FIXTURE["clips"]]
    words = resolve_timed_words("unused.mp4", clips, FIXTURE["caption_override"], END)
    cues = caption_cues_for_clips(
        clips, END, caption_override=FIXTURE["caption_override"], timed_words=words,
    )
    hook = hook_cue(FIXTURE["hook_text"], END)
    return calls, suppress_captions_during_hook(cues, hook["end"], FIXTURE["hook_text"])


def _first_cue(cues, text):
    return next(c for c in cues if c["text"].startswith(text))


def test_primed_pass_is_flagged_as_skipping_speech():
    assert longest_unheard_speech(FIXTURE["recognized_primed"], SILENCES, END) > 20
    assert longest_unheard_speech(FIXTURE["recognized_unprimed"], SILENCES, END) < 2


def test_mikeitz_captions_follow_the_speech(monkeypatch):
    calls, cues = _cues(monkeypatch)
    assert calls == [True, False]  # primed pass, then one unprimed retry
    spoken = {w["word"].strip(".,?"): w["start"] for w in reversed(FIXTURE["recognized_unprimed"])}
    # Was 6.89s / 14.40s / 17.41s: 2-4s late after the hook.
    assert _first_cue(cues, "Pharaoh dreams")["start"] == pytest.approx(spoken["Pharaoh"], abs=0.25)
    assert _first_cue(cues, "None of his")["start"] == pytest.approx(spoken["None"], abs=0.25)
    assert _first_cue(cues, "His butler")["start"] == pytest.approx(spoken["His"], abs=0.25)
    assert _first_cue(cues, "Egypt will")["start"] == pytest.approx(spoken["Egypt"], abs=0.25)


def test_good_primed_pass_runs_whisper_once(monkeypatch):
    calls: list[bool] = []

    def fake(audio, *, prompt="", model_size="base", content_end=None):
        calls.append(bool(prompt))
        return [dict(w) for w in FIXTURE["recognized_unprimed"]]

    monkeypatch.setattr(caption_timing, "transcribe_word_timings", fake)
    out = transcribe_checked("x.mp4", prompt="script", content_end=END, silences=SILENCES)
    assert calls == [True]
    assert len(out) == len(FIXTURE["recognized_unprimed"])


def test_unprimed_retry_is_ignored_when_it_is_no_better(monkeypatch):
    def fake(audio, *, prompt="", model_size="base", content_end=None):
        return [dict(w) for w in FIXTURE["recognized_primed"]] if prompt else []

    monkeypatch.setattr(caption_timing, "transcribe_word_timings", fake)
    out = transcribe_checked("x.mp4", prompt="script", content_end=END, silences=SILENCES)
    assert len(out) == len(FIXTURE["recognized_primed"])
