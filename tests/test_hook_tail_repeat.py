"""Vayechi (Dec 23, 2026): the tail of the hook question was shown twice.

The gold hook "Imagine your final minutes with family. What would you say?"
runs 0-3s, but "would you say?" was still being spoken after 3s. The hook
suppressor only consumed hook words that started before 3s, so
"would you say?" came back as a white caption at 3.05-4.22s.
"""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from src import caption_timing
from src.on_screen_overlay import (
    ClipTranscript,
    caption_cues_for_clips,
    hook_cue,
    resolve_timed_words,
    suppress_captions_during_hook,
)

FIXTURE = json.loads(
    (Path(__file__).parent / "fixtures" / "vayechi_caption_timing.json").read_text()
)
SILENCES = [tuple(s) for s in FIXTURE["silences"]]
END = FIXTURE["content_end"]
HOOK = FIXTURE["hook_text"]


def _shown_cues(monkeypatch, hook_text=HOOK):
    def fake(audio, *, prompt="", model_size="base", content_end=None):
        key = "recognized_primed" if prompt else "recognized_unprimed"
        return [dict(w) for w in FIXTURE[key]]

    monkeypatch.setattr(caption_timing, "transcribe_word_timings", fake)
    monkeypatch.setattr(caption_timing, "detect_silences", lambda *_a, **_k: SILENCES)
    clips = [ClipTranscript(**c) for c in FIXTURE["clips"]]
    words = resolve_timed_words("unused.mp4", clips, FIXTURE["caption_override"], END)
    cues = caption_cues_for_clips(
        clips, END, caption_override=FIXTURE["caption_override"], timed_words=words,
    )
    hook = hook_cue(hook_text, END)
    return cues, suppress_captions_during_hook(cues, hook["end"], hook_text)


def test_vayechi_hook_question_tail_is_not_repeated(monkeypatch):
    raw, shown = _shown_cues(monkeypatch)
    # The straddling cue really is the hook's second sentence.
    straddle = next(c for c in raw if c["text"] == "What would you say?")
    assert straddle["start"] < 3.0 < straddle["end"]
    texts = [c["text"] for c in shown]
    # Was ["would you say?", "In this week's", ...].
    assert texts[0] == "In this week's"
    assert shown[0]["start"] == pytest.approx(4.22, abs=0.05)
    hook_words = {"imagine", "your", "final", "minutes", "with", "family", "what", "would", "you", "say"}
    early = [c for c in shown if c["start"] < 6.0]
    for cue in early:
        words = {w.strip(".,?").lower() for w in cue["text"].split()}
        assert not words & hook_words, cue


def test_vayechi_shortened_hook_still_captions_its_second_sentence(monkeypatch):
    # If the hook were cut to the first sentence, "What would you say?" is
    # not on the hook and must stay captioned.
    _raw, shown = _shown_cues(monkeypatch, "Imagine your final minutes with family.")
    assert [c["text"] for c in shown][:2] == ["What would you say?", "In this week's"]


def test_hook_tail_after_hook_end_in_its_own_cue_is_hidden():
    cues = [
        {"text": "Imagine your final minutes with family.", "start": 0.0, "end": 2.6},
        {"text": "What would you say?", "start": 3.1, "end": 4.2},
        {"text": "In this week's", "start": 4.2, "end": 4.9},
    ]
    out = suppress_captions_during_hook(cues, hook_end=3.0, hook_text=HOOK)
    assert [c["text"] for c in out] == ["In this week's"]


def test_repeated_sentence_after_hook_is_kept_once_hook_is_consumed():
    cues = [
        {"text": "Imagine your final minutes with family. What would you say?", "start": 0.0, "end": 2.9},
        {"text": "What would you say?", "start": 3.2, "end": 4.2},
    ]
    out = suppress_captions_during_hook(cues, hook_end=3.0, hook_text=HOOK)
    assert [c["text"] for c in out] == ["What would you say?"]
