"""Captions must follow pauses in speech, not run ahead through them.

Regression: Chanukah compose 57081540 (Yonah, Dec 3). Clip 1 is spoken as
"The enemy had outlawed Jewish practices, and" / short pause /
"desecrated the Temple. The Jews fought back, and won." / 1.6s pause /
"The special holiday prayers ...". Words the speech recognizer missed were
even-split across the pauses, so captions advanced while he was silent and
sentences were folded into one block.
"""
from __future__ import annotations

import subprocess

import pytest

from src import caption_timing
from src.caption_timing import (
    _speech_fits_windows,
    align_script_to_timings,
    detect_silences,
    split_override_paragraphs,
    timed_override_words,
    timed_script_words,
)
from src.on_screen_overlay import (
    ClipTranscript,
    caption_cues_for_clips,
    even_split_caption_words,
    hold_cues_through_pauses,
    polish_caption_cues,
    resolve_timed_words,
)

# Pauses measured on the real clip-1 audio (ffmpeg silencedetect, seconds).
SHORT_PAUSE = (18.75, 19.30)
LONG_PAUSE = (20.96, 22.59)
SILENCES = [SHORT_PAUSE, LONG_PAUSE]

CLIP1 = (
    "The enemy had outlawed Jewish practices, and desecrated the Temple. "
    "The Jews fought back, and won. The special holiday prayers focus "
    "mostly on this miraculous military victory."
)


def _w(word, start, end):
    return {"word": word, "start": start, "end": end}


def _clip1_recognized_with_gaps():
    """Recognizer hears only some words: the rest must be interpolated."""
    return [
        _w("The", 15.12, 15.22), _w("enemy", 15.22, 15.48), _w("had", 15.48, 15.72),
        _w("outlawed", 15.72, 16.34), _w("Jewish", 16.34, 16.58),
        _w("practices,", 16.58, 17.12), _w("and", 17.62, 17.70),
        _w("desecrated", 17.70, 18.14),
        # "the Temple. The Jews fought back, and" missed (short pause inside)
        _w("won.", 20.64, 20.84),
        # "The special holiday prayers focus mostly on this miraculous" missed
        # (1.6s pause inside)
        _w("military", 25.64, 26.02), _w("victory.", 26.02, 26.70),
    ]


def _in_pause(t, pause):
    return pause[0] < t < pause[1]


def test_unaligned_words_are_not_timed_inside_a_pause():
    words = CLIP1.split()
    out = align_script_to_timings(words, _clip1_recognized_with_gaps(), silences=SILENCES)
    assert [w["word"] for w in out] == words
    unaligned = [w for w in out if not w["aligned"]]
    assert unaligned, "regression needs interpolated words"
    for w in unaligned:
        for pause in SILENCES:
            assert not _in_pause(w["start"] + 1e-6, pause), (w["word"], w["start"])
    by_word = {w["word"]: w for w in out}
    # First words after the long pause start when speech resumes, not before.
    assert by_word["special"]["start"] >= LONG_PAUSE[1] - 1e-6
    assert by_word["holiday"]["start"] >= LONG_PAUSE[1] - 1e-6
    # Words between the short pause's neighbours start after it, too.
    assert by_word["Jews"]["start"] >= SHORT_PAUSE[1] - 1e-6
    # No word is held across the long pause by a straddling slot.
    assert by_word["The"]["end"] <= by_word["The"]["start"] + 1.0


def test_without_silences_gap_filling_is_unchanged():
    words = CLIP1.split()
    plain = align_script_to_timings(words, _clip1_recognized_with_gaps())
    # Old behavior: "special" lands inside the long pause (this is the bug).
    special = next(w for w in plain if w["word"] == "special")
    assert _in_pause(special["start"], LONG_PAUSE)


def test_captions_hold_through_pause_then_resume_with_speech():
    clips = [ClipTranscript(1, CLIP1, 12.0)]
    aligned = align_script_to_timings(
        CLIP1.split(), _clip1_recognized_with_gaps(), silences=SILENCES,
    )
    cues = caption_cues_for_clips(clips, 40.0, timed_words=aligned)
    by_text = {c["text"]: c for c in cues}
    # No cue showing "holiday" starts while he is silent.
    holiday = next(c for c in cues if "holiday" in c["text"])
    assert holiday["start"] >= LONG_PAUSE[1] - 1e-6
    # Sentences stay separate cues: "...Temple." is not glued to "The Jews".
    temple = next(c for c in cues if c["text"].rstrip().endswith("Temple."))
    assert "Jews" not in temple["text"]
    # The cue ending the sentence before the long pause is held until the
    # next cue starts (no flashing off, and no early jump ahead).
    won = next(c for c in cues if c["text"].rstrip().endswith("won."))
    nxt = cues[cues.index(won) + 1]
    assert won["end"] == pytest.approx(nxt["start"])
    assert nxt["start"] >= LONG_PAUSE[1] - 1e-6
    assert by_text  # sanity


def test_hold_cues_bridges_short_gaps_only_and_not_the_last_cue():
    cues = [
        {"text": "a b", "start": 0.0, "end": 1.0},
        {"text": "c d", "start": 2.0, "end": 3.0},      # gap 1.0 -> bridged
        {"text": "e f", "start": 6.5, "end": 7.5},      # gap 3.5 -> not bridged
        {"text": "g h", "start": 7.5, "end": 8.0},      # touching -> unchanged
    ]
    out = hold_cues_through_pauses(cues)
    assert out[0]["end"] == pytest.approx(2.0)
    assert out[1]["end"] == pytest.approx(3.0)
    assert out[2]["end"] == pytest.approx(7.5)
    assert out[3]["end"] == pytest.approx(8.0)
    assert cues[0]["end"] == pytest.approx(1.0)  # input not mutated


def test_polish_does_not_merge_a_short_cue_across_a_full_stop():
    cues = [
        {"text": "The Jews fought back, and won.", "start": 0.0, "end": 2.0},
        {"text": "Done.", "start": 2.0, "end": 2.1},  # 0.1s < 0.4s minimum, ends a sentence
        {"text": "the special prayers focus", "start": 3.0, "end": 4.0},
    ]
    out = polish_caption_cues(cues, content_end=10.0)
    texts = [c["text"] for c in out]
    assert "The Jews fought back, and won." in texts  # untouched
    assert not any("won. Done." in t for t in texts)
    short = next(c for c in out if c["text"] == "Done.")
    assert short["end"] - short["start"] >= 0.4 - 1e-9
    assert short["end"] <= 3.0 + 1e-9  # stretched, never into the next cue


def test_polish_still_merges_a_short_cue_mid_sentence():
    cues = [
        {"text": "only enough for", "start": 0.0, "end": 1.0},
        {"text": "one", "start": 1.0, "end": 1.1},
        {"text": "day, that burned", "start": 1.5, "end": 2.5},
    ]
    out = polish_caption_cues(cues, content_end=10.0)
    assert [c["text"] for c in out] == ["only enough for one", "day, that burned"]


def test_polish_short_cue_after_stop_merges_forward_when_it_continues():
    cues = [
        {"text": "It ends here.", "start": 0.0, "end": 1.0},
        {"text": "But", "start": 1.0, "end": 1.1},          # no stop of its own
        {"text": "the Talmud, on", "start": 1.2, "end": 2.2},
    ]
    out = polish_caption_cues(cues, content_end=10.0)
    assert [c["text"] for c in out] == ["It ends here.", "But the Talmud, on"]


def test_detect_silences_parses_ffmpeg_output(monkeypatch):
    stderr = (
        "[silencedetect @ 0x1] silence_start: 18.752208\n"
        "[silencedetect @ 0x1] silence_end: 19.300917 | silence_duration: 0.548709\n"
        "frame= 874 fps=0.0 q=-0.0 size=N/A time=00:00:29.13 [silencedetect @ 0x1] silence_start: 20.963354\n"
        "[silencedetect @ 0x1] silence_end: 22.58675 | silence_duration: 1.623396\n"
        "[silencedetect @ 0x1] silence_start: 68.779792\n"
    )

    def fake_run(*a, **k):
        return subprocess.CompletedProcess(a, 0, stdout="", stderr=stderr)

    monkeypatch.setattr(caption_timing.subprocess, "run", fake_run)
    out = detect_silences("x.mp4")
    assert out == [(18.752208, 19.300917), (20.963354, 22.58675)]


def test_detect_silences_never_raises(monkeypatch):
    def boom(*a, **k):
        raise FileNotFoundError("ffmpeg")

    monkeypatch.setattr(caption_timing.subprocess, "run", boom)
    assert detect_silences("x.mp4") == []


def test_timed_script_words_uses_given_silences():
    out = timed_script_words(
        "unused.mp4", CLIP1, 40.0,
        recognized=_clip1_recognized_with_gaps(), silences=SILENCES,
    )
    holiday = next(w for w in out if w["word"] == "holiday")
    assert holiday["start"] >= LONG_PAUSE[1] - 1e-6


# --- per-clip override paragraphs ------------------------------------------

VO0 = "What is the real miracle of HAh-nu-kah?? Was it the MAK uh-bees defeating the army?"
OV0 = "What is the real miracle of Hanukkah? Was it the Maccabees defeating the army?"
VO1 = "The enemy had outlawed practices. The Jews won."
OV1 = "The enemy had outlawed practices. The Jews won."


def _recognized_two_clips():
    # Clip 0 spoken in 0-6s (phonetic words recognized as-is), clip 1 in 7-11s.
    words0 = VO0.split()
    rec = []
    t = 0.0
    for w in words0:
        rec.append(_w(w, t, t + 0.4))
        t += 0.4
    words1 = VO1.split()
    t = 7.0
    for w in words1:
        rec.append(_w(w, t, t + 0.4))
        t += 0.4
    return rec


def test_split_override_paragraphs_ignores_blank_lines_and_spacing():
    text = "One two.\n\n  Three   four. \nFive.\n"
    assert split_override_paragraphs(text) == ["One two.", "Three four.", "Five."]
    assert split_override_paragraphs("") == []


def test_override_paragraphs_are_timed_on_each_clips_voiceover():
    out = timed_override_words(
        "unused.mp4", [VO0, VO1], [OV0, OV1], 40.0,
        recognized=_recognized_two_clips(), silences=[],
    )
    assert [w["word"] for w in out] == OV0.split() + OV1.split()  # display text
    n0 = len(OV0.split())
    clip0, clip1 = out[:n0], out[n0:]
    vo0_end = len(VO0.split()) * 0.4
    assert clip0[0]["start"] == pytest.approx(0.0)
    assert clip0[-1]["end"] <= vo0_end + 1e-6
    # Clip 1 words sit exactly on clip 1's speech, unaffected by clip 0's
    # different word count.
    assert clip1[0]["start"] == pytest.approx(7.0)
    assert clip1[-1]["end"] == pytest.approx(7.0 + len(VO1.split()) * 0.4)
    starts = [w["start"] for w in out]
    assert starts == sorted(starts)
    # "Hanukkah" is shown while the (phonetic) word is being said.
    hanukkah = next(w for w in out if w["word"] == "Hanukkah?")
    assert 2.4 <= hanukkah["start"] < 3.2


def test_override_paragraph_count_mismatch_falls_back():
    assert timed_override_words(
        "unused.mp4", [VO0, VO1], [OV0 + " " + OV1], 40.0,
        recognized=_recognized_two_clips(), silences=[],
    ) == []
    assert timed_override_words(
        "unused.mp4", [VO0, ""], [OV0, OV1], 40.0,
        recognized=_recognized_two_clips(), silences=[],
    ) == []


def test_resolve_timed_words_uses_per_clip_path_when_counts_match(monkeypatch):
    rec = _recognized_two_clips()
    seen = {}

    def fake_transcribe(audio, *, prompt="", model_size="base", content_end=None):
        seen["prompt"] = prompt
        seen["calls"] = seen.get("calls", 0) + 1
        return rec

    monkeypatch.setattr(caption_timing, "transcribe_word_timings", fake_transcribe)
    monkeypatch.setattr(caption_timing, "detect_silences", lambda *_a, **_k: [])
    clips = [ClipTranscript(0, VO0, 6.5), ClipTranscript(1, VO1, 4.5)]
    out = resolve_timed_words(
        "unused.mp4", clips, OV0 + "\n" + OV1, 11.0,
    )
    assert [w["word"] for w in out] == OV0.split() + OV1.split()
    # Whisper is primed with the real-spelling script; one pass only.
    assert "Hanukkah" in seen["prompt"]
    assert seen["calls"] == 1


def test_resolve_timed_words_keeps_old_path_when_counts_differ(monkeypatch):
    rec = _recognized_two_clips()
    monkeypatch.setattr(
        caption_timing, "transcribe_word_timings",
        lambda audio, *, prompt="", model_size="base", content_end=None: rec,
    )
    monkeypatch.setattr(caption_timing, "detect_silences", lambda *_a, **_k: [])
    clips = [ClipTranscript(0, VO0, 6.0), ClipTranscript(1, VO1, 4.0)]
    one_blob = OV0 + " " + OV1  # a single paragraph for two clips
    out = resolve_timed_words("unused.mp4", clips, one_blob, 40.0)
    assert [w["word"] for w in out][:3] == one_blob.split()[:3]


def test_even_split_fallback_is_per_clip_when_paragraphs_match_clips():
    clips = [ClipTranscript(0, VO0, 10.0), ClipTranscript(1, VO1, 30.0)]
    words = even_split_caption_words(clips, 40.0, OV0 + "\n" + OV1)
    n0 = len(OV0.split())
    assert words[n0 - 1]["end"] == pytest.approx(10.0)
    assert words[n0]["start"] == pytest.approx(10.0)
    # Mismatched paragraph count keeps the old whole-video split.
    blob = even_split_caption_words(clips, 40.0, OV0)
    assert blob[-1]["end"] == pytest.approx(40.0)


def test_implausible_per_clip_speech_is_rejected_by_windows():
    # Whisper echoed its prompt: clip 0's words show up ~27s late.
    garbage = [_w(w, 27.0 + i * 0.1, 27.1 + i * 0.1) for i, w in enumerate(VO0.split())]
    garbage += [_w(w, 40.0 + i * 0.1, 40.1 + i * 0.1) for i, w in enumerate(VO1.split())]
    windows = [(0.0, 6.5), (6.5, 11.0)]
    assert timed_override_words(
        "unused.mp4", [VO0, VO1], [OV0, OV1], 60.0,
        recognized=garbage, silences=[], windows=windows,
    ) == []
    # Same recognition without a window check is accepted (old behavior).
    assert timed_override_words(
        "unused.mp4", [VO0, VO1], [OV0, OV1], 60.0,
        recognized=garbage, silences=[],
    )
    # Good recognition passes the window check.
    assert timed_override_words(
        "unused.mp4", [VO0, VO1], [OV0, OV1], 40.0,
        recognized=_recognized_two_clips(), silences=[], windows=windows,
    )


def test_speech_fits_windows_tolerates_small_drift():
    seg0 = [_w("a", 0.3, 0.6), _w("b", 5.9, 6.4)]
    seg1 = [_w("c", 7.0, 7.4), _w("d", 11.5, 11.9)]
    assert _speech_fits_windows([seg0, seg1], [(0.0, 6.5), (6.5, 11.0)])
    assert not _speech_fits_windows([seg0, []], [(0.0, 6.5), (6.5, 11.0)])


def test_resolve_timed_words_falls_back_when_per_clip_speech_is_implausible(monkeypatch):
    """Per-clip path rejected by the window check -> old whole-override path."""
    rec = _recognized_two_clips()  # speech at 0-6s and 7-10s
    calls = []

    def fake_transcribe(audio, *, prompt="", model_size="base", content_end=None):
        calls.append(prompt)
        return rec

    monkeypatch.setattr(caption_timing, "transcribe_word_timings", fake_transcribe)
    # The soundtrack is silent after the speech ends (~10s), so the primed
    # pass heard everything and no unprimed retry is needed.
    monkeypatch.setattr(
        caption_timing, "detect_silences", lambda *_a, **_k: [(10.5, 40.0)],
    )
    # Plan says clip 0 is 30s long, so clip 1's speech (7s) is nowhere near
    # its planned window (30-40s).
    clips = [ClipTranscript(0, VO0, 30.0), ClipTranscript(1, VO1, 10.0)]
    out = resolve_timed_words("unused.mp4", clips, OV0 + "\n" + OV1, 40.0)
    assert out  # still timed from the audio via the old path
    assert len(calls) == 1  # no second Whisper pass
