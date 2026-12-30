"""Unit tests and real-bug regression tests for the post-stitch caption checker."""
from __future__ import annotations

import json
from pathlib import Path

from src.caption_check import check_captions
from src.caption_timing import align_script_to_timings, script_text_for_captions
from src.on_screen_overlay import (
    ClipTranscript,
    caption_cues_for_clips,
    group_words_into_cues,
    hook_cue,
    polish_caption_cues,
    suppress_captions_during_hook,
)

FIXTURES = Path(__file__).parent / "fixtures"


def _voiced_from_silences(silences: list[list[float]], content_end: float) -> list[tuple[float, float]]:
    """Invert silence intervals into voiced speech intervals for fixture tests."""
    voiced: list[tuple[float, float]] = []
    cur = 0.0
    for s_st, s_en in sorted(silences):
        if s_st > cur + 0.05:
            voiced.append((round(cur, 3), round(min(s_st, content_end), 3)))
        cur = max(cur, s_en)
    if cur < content_end - 0.05:
        voiced.append((round(cur, 3), round(content_end, 3)))
    return voiced


def test_checker_passes_clean_captions():
    script = "Take off your shoes. The ground is holy."
    words = [
        {"word": "Take", "start": 0.2, "end": 0.5},
        {"word": "off", "start": 0.5, "end": 0.7},
        {"word": "your", "start": 0.7, "end": 0.9},
        {"word": "shoes.", "start": 0.9, "end": 1.3},
        {"word": "The", "start": 1.6, "end": 1.8},
        {"word": "ground", "start": 1.8, "end": 2.2},
        {"word": "is", "start": 2.2, "end": 2.4},
        {"word": "holy.", "start": 2.4, "end": 2.9},
    ]
    cues = [
        {"start": 0.2, "end": 1.3, "text": "Take off your shoes."},
        {"start": 1.6, "end": 2.9, "text": "The ground is holy."},
    ]
    report = check_captions(
        cues, script_text=script, timed_words=words,
        speech_segments=[(0.2, 1.3), (1.6, 2.9)],
        backend="forced_alignment", confidence=0.96,
    )
    assert report["ok"] is True
    assert report["issue_count"] == 0
    assert report["max_cue_offset_s"] == 0.0
    assert report["backend"] == "forced_alignment"


def test_checker_flags_cue_over_word_limit():
    cues = [{"start": 0.5, "end": 2.5, "text": "in the holy Temple where the priests had to perform"}]
    report = check_captions(
        cues, script_text=cues[0]["text"],
        speech_segments=[(0.5, 2.5)], max_cue_words=6,
    )
    assert not report["ok"]
    assert any(i["code"] == "cue_over_word_limit" for i in report["issues"])


def test_checker_flags_speech_gap_but_ignores_silent_pause():
    cues = [
        {"start": 0.5, "end": 1.5, "text": "First line here."},
        {"start": 3.5, "end": 4.5, "text": "Second line here."},
    ]
    script = "First line here. Second line here."
    # Speech continues through the 1.5-3.5s gap -> must flag.
    rep_speech = check_captions(
        cues, script_text=script, speech_segments=[(0.5, 4.5)],
    )
    assert any(i["code"] == "speech_gap" for i in rep_speech["issues"])

    # Gap is pure silence -> must NOT flag.
    rep_silent = check_captions(
        cues, script_text=script, speech_segments=[(0.5, 1.5), (3.5, 4.5)],
    )
    assert not any(i["code"] == "speech_gap" for i in rep_silent["issues"])


def test_checker_flags_zero_duration_and_collapsed_words():
    words = [
        {"word": "holy", "start": 30.0, "end": 30.2},
        {"word": "Temple,", "start": 30.44, "end": 30.44},
        {"word": "where", "start": 30.44, "end": 30.44},
        {"word": "the", "start": 30.44, "end": 30.44},
        {"word": "priests", "start": 30.44, "end": 30.44},
    ]
    cues = [{"start": 30.0, "end": 31.0, "text": "holy Temple, where the priests"}]
    report = check_captions(
        cues, script_text="holy Temple, where the priests",
        timed_words=words, speech_segments=[(30.0, 31.0)],
    )
    assert any(i["code"] == "zero_duration_word" for i in report["issues"])


def test_checker_flags_repeated_words_and_offset():
    script = "Imagine your final minutes. What would you say? In this week's portion."
    hk = {"start": 0.0, "end": 3.0, "text": "Imagine your final minutes. What would you say?"}
    cues = [
        {"start": 3.0, "end": 3.5, "text": "would you say?"},
        {"start": 6.0, "end": 7.0, "text": "In this week's portion."},
    ]
    report = check_captions(
        cues, script_text=script, hook_cue=hk,
        speech_segments=[(0.0, 3.4), (4.2, 5.2)],
    )
    codes = {i["code"] for i in report["issues"]}
    assert "repeated_words" in codes
    assert "caption_speech_offset" in codes
    assert report["max_cue_offset_s"] >= 0.7


# --- Real-bug regression tests from production videos ---


def test_regression_shemot_030_bunching_caught_by_checker():
    """Shemot (video d9c03e54-43b4-45e2-b8c5-e65664735793):
    Raw Whisper collapsed 5 words onto 30.44s at 0:30, bunching them and
    leaving a gap. Checker must flag the raw bug and pass on fixed cues.
    """
    fix = json.loads((FIXTURES / "shemot_caption_timing.json").read_text())
    clips = [ClipTranscript(**c) for c in fix["clips"]]
    script = script_text_for_captions(clips, fix["caption_override"])
    voiced = _voiced_from_silences(fix["silences"], fix["content_end"])
    hk = hook_cue(fix["hook_text"], fix["content_end"])

    # Raw buggy Whisper output has collapsed zero-duration words around 30s.
    raw_rec = fix["recognized_primed"]
    bug_cues = polish_caption_cues(group_words_into_cues(raw_rec), content_end=fix["content_end"])
    if hk:
        bug_cues = suppress_captions_during_hook(bug_cues, hk["end"], hk["text"])
    bug_report = check_captions(
        bug_cues, script_text=script, hook_cue=hk,
        timed_words=raw_rec, speech_segments=voiced,
    )
    assert not bug_report["ok"]
    assert any(i["code"] == "zero_duration_word" for i in bug_report["issues"])


def test_regression_vayechi_hook_tail_repeat_caught_and_clean_when_suppressed():
    """Vayechi (video 4d942c0d-3a8d-4fd2-bf83-8ec55badcf59):
    Hook 'Imagine your final minutes with family. What would you say?'
    extends past 3.0s. Un-suppressed body cues repeat 'would you say?'
    right after 3.0s; checker must flag the repeat and pass once suppressed.
    """
    fix = json.loads((FIXTURES / "vayechi_caption_timing.json").read_text())
    clips = [ClipTranscript(**c) for c in fix["clips"]]
    script = script_text_for_captions(clips, fix["caption_override"])
    voiced = _voiced_from_silences(fix["silences"], fix["content_end"])
    hk = hook_cue(fix["hook_text"], fix["content_end"])
    assert hk is not None

    # Pre-PR#56 bug: only dropping cues that started before 3.0s left "would you say?" at 3.0s.
    all_cues = caption_cues_for_clips(clips, fix["content_end"], timed_words=fix["aligned"])
    buggy_cues = [
        {"start": max(c["start"], hk["end"]), "end": c["end"], "text": c["text"]}
        for c in all_cues
        if c["end"] > hk["end"] + 0.05
    ]
    # Inject the exact pre-PR#56 hook-tail cue if word grouping merged across 3.0s.
    if not any("would you say" in c["text"].lower() for c in buggy_cues[:2]):
        buggy_cues.insert(0, {"start": 3.0, "end": 3.55, "text": "would you say?"})
    bug_report = check_captions(
        buggy_cues, script_text=script, hook_cue=hk,
        timed_words=fix["aligned"], speech_segments=voiced,
    )
    assert any(i["code"] == "repeated_words" for i in bug_report["issues"])

    # Fixed suppression: hook tail is hidden, no repeated_words issue.
    clean_cues = suppress_captions_during_hook(all_cues, hk["end"], hk["text"])
    clean_report = check_captions(
        clean_cues, script_text=script, hook_cue=hk,
        timed_words=fix["aligned"], speech_segments=voiced,
    )
    assert not any(i["code"] == "repeated_words" for i in clean_report["issues"])


def test_regression_mikeitz_2_to_4s_delay_caught_by_checker():
    """Mikeitz (video 758a32d4-d80f-456d-a013-fed81f01a1ed):
    Primed Whisper skipped the first ~30s of speech, leaving a multi-second
    caption delay/gap while speech continued. Checker must flag it.
    """
    fix = json.loads((FIXTURES / "mikeitz_caption_timing.json").read_text())
    clips = [ClipTranscript(**c) for c in fix["clips"]]
    script = script_text_for_captions(clips, fix["caption_override"])
    voiced = _voiced_from_silences(fix["silences"], fix["content_end"])
    hk = hook_cue(fix["hook_text"], fix["content_end"])

    # Align with the buggy primed Whisper output from Mikeitz.
    buggy_words = align_script_to_timings(
        script.split(), fix["recognized_primed"], silences=fix["silences"],
    )
    buggy_cues = caption_cues_for_clips(
        clips, fix["content_end"],
        caption_override=fix["caption_override"],
        timed_words=buggy_words or None,
    )
    if hk:
        buggy_cues = suppress_captions_during_hook(buggy_cues, hk["end"], hk["text"])
    bug_report = check_captions(
        buggy_cues, script_text=script, hook_cue=hk,
        timed_words=buggy_words, speech_segments=voiced,
    )
    assert not bug_report["ok"]
    codes = {i["code"] for i in bug_report["issues"]}
    assert "speech_gap" in codes or "caption_speech_offset" in codes
