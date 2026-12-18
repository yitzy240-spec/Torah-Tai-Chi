from __future__ import annotations
import inspect
import os
import re
from pathlib import Path
from typing import Any, Awaitable, Callable, Optional, Union
from src.kie_client import KieClient, KieTaskFailed
from src.kie_task_persist import kie_result_urls
from src.models import Clip
from src.settings import (
    CHAIN_CONTINUITY_LOCK, CHAIN_REFERENCE_LOCK, ENVIRONMENT_LOCK,
    ENVIRONMENT_LOCK_CHAINED, HANDOFF_FRAMING_LOCK, LIP_SYNC_LOCK,
    LOGO_LOCK, SCENE_DIRECTION_AUTHORITY, STATIC_CAMERA_KEYWORDS, STYLE_LOCK,
    WARDROBE_LOCK,
)


SEEDANCE_MODEL = "bytedance/seedance-2"
# Kie's Seedance createTask accepts an INTEGER 4-15s (verified against
# docs.kie.ai 2026-09-14; default 5) and 422s otherwise. models.py's Clip
# enforces this, but operator edits reach the renderer via
# model_copy(update=...) — which does NOT re-run Pydantic validation — so
# a bad duration_s in the clips table would sail straight to Kie and fail
# the render AFTER the operator waited (Ha'azinu 2026-09-13, a 3s clip).
# Clamp at the boundary: this is the last line of defense before the API.
KIE_DURATION_MIN_S = 4
KIE_DURATION_MAX_S = 15


def clamp_duration_s(seconds) -> int:
    """Coerce any stored duration into Kie's accepted integer range."""
    try:
        n = int(round(float(seconds)))
    except (TypeError, ValueError):
        return KIE_DURATION_MIN_S
    return max(KIE_DURATION_MIN_S, min(KIE_DURATION_MAX_S, n))


class KieRenderNotSaved(RuntimeError):
    """A Kie task was created (and billed) but its render never reached
    local disk — poll timed out / kept erroring, or every download failed.

    Carries the task_id and any known result URLs so the job's
    error_message and logs point straight at the recoverable asset.
    """

    def __init__(self, task_id: str, result_urls: list[str], cause: BaseException):
        self.task_id = task_id
        self.result_urls = list(result_urls)
        self.cause = cause
        super().__init__(
            f"Kie task {task_id} was billed but its render was not retrieved "
            f"({type(cause).__name__}: {cause}); recover via Kie recordInfo"
            + (f" — result URL {self.result_urls[0]}" if self.result_urls else "")
        )


MAX_REFS = 9
MAX_DOJO_REFS = 4  # was 3; bumped to improve dojo setting consistency
                   # (previous 2 dojo + 7 char ratio let dojo drift across clips)


# How a chained clip carries the previous clip's last frame to Seedance.
#   "first_frame": first_frame_url (default). Kie forbids any reference_*
#       field alongside it, so the chained clip gets NO identity refs.
#   "reference": the frame becomes reference image 1 and the normal refs
#       follow; CHAIN_REFERENCE_LOCK tells the model to open on it.
# Noach 2026-10-13: a chained clip-1 render drifted on the sleeves with no
# refs to hold it. Set SEEDANCE_CHAIN_MODE=reference to probe the other mode.
CHAIN_MODES = ("first_frame", "reference")


def parse_chain_mode(value: Optional[str]) -> str:
    """Unknown or empty values fall back to "first_frame" (current behaviour)."""
    mode = (value or "").strip().lower()
    if mode in CHAIN_MODES:
        return mode
    if mode:
        print(f"[chain-mode] unknown chain mode {value!r}; using first_frame")
    return "first_frame"


CHAIN_MODE = parse_chain_mode(os.environ.get("SEEDANCE_CHAIN_MODE"))


def prompt_lock_flags(prompt: str) -> dict:
    """Which prompt locks reached a Seedance request (for execution_events)."""
    return {
        "wardrobe": WARDROBE_LOCK in prompt,
        "logo": LOGO_LOCK in prompt,
        "lip_sync": LIP_SYNC_LOCK in prompt,
        "chain_continuity": CHAIN_CONTINUITY_LOCK in prompt,
        "chain_reference": CHAIN_REFERENCE_LOCK in prompt,
        "environment_chained": ENVIRONMENT_LOCK_CHAINED in prompt,
        "handoff": HANDOFF_FRAMING_LOCK in prompt,
    }


# Words Seedance's TTS mispronounces badly enough to produce audibly
# distorted output. The script-generator system prompt already
# instructs Claude to use phonetic / English-equivalent forms when
# IT writes scripts, but the operator can edit voiceovers per-clip
# in Phase 2 — and as of 2026-05-28 Modal honors those edits at
# render time (clips_only_job pulls voiceover from the clips table).
# Without normalization, the operator's edit "the cultivation of
# Chi in the HEART" bypasses Claude's policy and Seedance produces
# harmonic distortion on the bare "Chi" syllable. Yonah heard this
# at 0:25 of Naso 2026-05-28.
#
# Conservative: only words we have CONFIRMED produce distortion.
# Word boundaries (\b) so 'machine' / 'China' / 'chiropractor'
# aren't touched. Case-preserving via separate patterns per case
# variant so 'Chi' → 'Chee' and 'chi' → 'chee'.
_TTS_REPLACEMENTS: list[tuple[re.Pattern, str]] = [
    (re.compile(r"\bChi\b"),    "Chee"),
    (re.compile(r"\bchi\b"),    "chee"),
    (re.compile(r"\bCHI\b"),    "CHEE"),
    # Same word, transliterated differently. Same distortion risk.
    (re.compile(r"\bQi\b"),     "Chee"),
    (re.compile(r"\bqi\b"),     "chee"),
    (re.compile(r"\bQI\b"),     "CHEE"),
]


# Verified third-person stage direction inserted between adjacent
# sentences in the voiceover. Tested 2026-06-01 via single-clip
# Seedance render — produces a clean ~1.4s pause with mouth closed
# and no leaked stage direction (see
# docs/superpowers/specs/2026-06-02-sentence-beats-cadence-design.md).
# Within the prompt, Seedance treats this as a director note (because
# it's third-person, present-tense, ending with a colon) rather than
# character speech — the model holds the mouth still and resyncs
# before the next `Character speaks:` block.
_BEAT_TEXT = "Rav Eli holds the moment, breathes calmly, then continues:"

# Common short abbreviations that end with a period followed by a
# proper noun. The base sentence-split regex (period + whitespace +
# capital) would false-split on `Dr. Smith` etc. — pre-mask them so
# the operator's natural prose ("Dr. Cohen said hello. He walked
# away.") splits at ONE boundary, not two.
_ABBREV_MASK = re.compile(r'\b(Dr|Mr|Mrs|Ms|St|Sr|Jr|vs|etc)\.(\s+)(?=[A-Z])')
# `?` is deliberately NOT a split boundary: Seedance's TTS already gives
# a question its natural rising pause inside a quoted block, and the
# written beat on top of it rendered as 1.3–2.6s of dead air (measured
# across four Ki Teitzei clip-1 renders, 2026-08-17). The operator can't
# opt out — deleting the `?` just hands the split to the `.` — so the
# question join must not beat at all.
_SENTENCE_SPLIT = re.compile(r'(?<=[.!])\s+(?=[A-Z])')


_SPEECH_LINE = re.compile(r'^Character speaks: "(.*)"$', re.MULTILINE)


def spoken_text_in_prompt(prompt: str) -> list[str]:
    """The exact words Seedance is told to speak, one entry per
    `Character speaks:` block (after normalize_voiceover_for_tts).

    Logged with every Seedance request: the log keeps only the first 500
    prompt characters, and the speech sits after them, so "what exactly did
    Rav Eli get told to say in version N?" (Chanukah 2026-12-02/03, 17
    re-renders) otherwise has to be rebuilt from the clips table.
    """
    return _SPEECH_LINE.findall(prompt or "")


def _inject_sentence_beats(voiceover: str) -> str:
    """Render a voiceover as one or more `Character speaks: "..."` blocks
    with the verified beat line between adjacent sentences.

    Single-sentence voiceovers render identically to the pre-beat
    behavior so the change is a no-op for short clips. The split regex
    requires `.` or `!` followed by whitespace and a capital letter
    (`?` joins keep their natural TTS pause — see _SENTENCE_SPLIT);
    common short abbreviations (Dr., Mr., etc.) are pre-masked so they
    don't false-split.
    """
    # Mask abbreviation periods with a placeholder so the split regex
    # skips them. We use a NUL byte (\x00) which can't appear in real
    # voiceover text.
    masked = _ABBREV_MASK.sub(
        lambda m: f"{m.group(1)}\x00{m.group(2)}",
        voiceover.strip(),
    )
    sentences = _SENTENCE_SPLIT.split(masked)
    sentences = [s.replace('\x00', '.').strip() for s in sentences if s.strip()]
    # Two segments render as ONE block: with a single join, the written
    # beat is one conspicuous mid-clip hold — measured 1.28-2.65s (mean
    # ~2.1s) across 5 renders on 2 two-sentence Ki Teitzei clips
    # (2026-08-17), and the operator flagged it as dead air both times.
    # Natural one-block cadence measured 0.4-0.93s at the same
    # boundaries. 3+ segments keep the beat — that's the multi-sentence
    # flow the June cadence feature was built for ("videos read as
    # rushed").
    if len(sentences) <= 2:
        return f'Character speaks: "{voiceover}"\n'
    parts: list[str] = []
    for i, s in enumerate(sentences):
        parts.append(f'Character speaks: "{s}"')
        if i < len(sentences) - 1:
            parts.append(_BEAT_TEXT)
    return "\n".join(parts) + "\n"


# Quoted spans inside a delivery note. Openers must not be glued to a
# word character on the left (protects contractions: the ' in "doesn't"
# has word chars on both sides and never matches). Curly variants too —
# Claude-authored plans use them.
_QUOTED_SPAN = re.compile(
    r"(?<!\w)['‘“]([^'‘’“”]{1,80})['’”](?!\w)"
)
_EMPTY_PARENS = re.compile(r"\(\s*[,;\s]*\)")
_PUNCT_RUNS = re.compile(r"\s*,(\s*,)+")
_SPACE_RUNS = re.compile(r"\s{2,}")


def _sanitize_emotive_note(note: str) -> str:
    """Strip quoted fragments from a delivery note before prompt injection.

    Eikev 2026-07-28: the plan's note quoted script phrases —
    "each phrase ('seeing clearly,' 'feeling deeply,' ...) lands with a
    brief natural pause" — so Seedance saw the same words as speech AND
    instruction, blended them, and Rav Eli stuttered a spoken "brief"
    mid-sentence. Delivery notes direct TONE; any quoted text in them is
    script echo and must not reach the model.
    """
    out = _QUOTED_SPAN.sub("", note)
    out = _EMPTY_PARENS.sub("", out)
    out = _PUNCT_RUNS.sub(",", out)
    out = _SPACE_RUNS.sub(" ", out)
    return out.strip(" ,;—-").strip()


def normalize_voiceover_for_tts(text: str) -> str:
    """Apply known-good substitutions before sending voiceover to
    Seedance. Safety net for operator-edited voiceovers that bypass
    the script-generator's phonetic policy. Expand the table when
    new distortion-prone words are confirmed via spectrum analysis.
    """
    out = text
    for pat, repl in _TTS_REPLACEMENTS:
        out = pat.sub(repl, out)
    return out


def _select_refs(character_ref_urls: list[str], dojo_ref_urls: list[str],
                 setting_id: str,
                 jewish_ref_urls: Optional[list[str]] = None) -> list[str]:
    """Order references for Seedance, capped at MAX_REFS.

    For DOJO clips: dojo refs FIRST with guaranteed seats (up to
    MAX_DOJO_REFS), then jewish refs (clip-specific), then chars
    fill remainder. Dojo first because the room is what Seedance
    drifts on — without an anchor it invents a different studio
    every clip. We had 12 char refs and MAX_REFS=9, which under
    a chars-first ordering literally starved dojo refs to ZERO,
    plus dropped the last 3 chars by alphabetical sort. That
    regression shipped 2026-04-30 (commit 3336672 + 53ad4d3) and
    surfaced as Yonah complaining "the dojo isn't respected" and
    "the kippah keeps changing" — restored to pre-regression order
    here.

    For non-DOJO clips: chars + jewish (no scene refs available
    for outdoor archetypes; the archetype text in the prompt
    carries the setting).
    """
    jewish_ref_urls = jewish_ref_urls or []
    chars = list(character_ref_urls)
    if setting_id == "DOJO":
        dojos = dojo_ref_urls[:MAX_DOJO_REFS]
        char_room = max(0, MAX_REFS - len(dojos) - len(jewish_ref_urls))
        return (dojos + jewish_ref_urls + chars[:char_room])[:MAX_REFS]
    combined = chars + jewish_ref_urls
    return combined[:MAX_REFS]


def is_static_camera_direction(text: Optional[str]) -> bool:
    """True when the scene direction asks for a static/locked camera."""
    t = (text or "").lower()
    return any(k in t for k in STATIC_CAMERA_KEYWORDS)


def build_seedance_input(
    clip: Clip,
    character_ref_urls: list[str],
    dojo_ref_urls: list[str],
    first_frame_url: Optional[str],
    audio_url: Optional[str],
    resolution: str = "720p",
    reference_video_url: Optional[str] = None,
    jewish_ref_urls: Optional[list[str]] = None,
    override_ref_urls: Optional[list[str]] = None,
    chain_mode: Optional[str] = None,
    followed_by_chained: bool = False,
) -> dict:
    mode = parse_chain_mode(chain_mode) if chain_mode is not None else CHAIN_MODE
    voice_clause = "Voice matches @Audio1 in timbre and delivery. " if audio_url else ""
    # Per-clip delivery direction. Seedance is multimodal — the prompt
    # text influences BOTH the visual generation and the TTS delivery,
    # so a tone note like "speaks with rising warmth" or "measured,
    # patient teacher cadence" actually shifts the speech, not just the
    # visuals. Without this line, Seedance defaults to its flat reading
    # voice and Yonah's audience hears the same monotone every clip.
    # The note also tells the model to vary delivery across the video
    # so adjacent clips don't sound identical.
    emotive_note = _sanitize_emotive_note(getattr(clip, "emotive_note", None) or "")
    emotive_clause = (
        f'Delivery: {emotive_note}. '
        f'Speak with natural rise and fall — not a flat reading voice.\n'
        if emotive_note
        else 'Speak with natural rise and fall, like a teacher who cares about the words — not a flat reading voice.\n'
    )
    motion_addendum = (
        "\n\nUse the reference video as a motion study — mirror the tempo, "
        "trajectory, and stance of the core tai chi motion precisely, adapted "
        "to Rav Eli's body. The reference is silent; Rav Eli continues to "
        "speak the voiceover line naturally throughout — do not mute him or "
        "freeze his face. If the reference video cuts before the move "
        "resolves, continue past that cutoff and settle the body back to "
        "center. Take ONLY the body movement from the reference video — not "
        "its location, background, lighting, camera, or the demonstrator's "
        "appearance. The scene is the one described above.\n"
        if reference_video_url else ""
    )
    normalized_vo = normalize_voiceover_for_tts(clip.voiceover)
    if normalized_vo != clip.voiceover:
        print(
            f"[tts-normalize] clip {clip.index}: applied substitutions "
            f"({len(clip.voiceover)} chars → {len(normalized_vo)} chars)"
        )
    chain_frame = first_frame_url if not reference_video_url else None
    has_dialogue = bool((clip.voiceover or "").strip())
    lip_sync_clause = f"{LIP_SYNC_LOCK}\n" if has_dialogue else ""
    chain_via_refs = bool(chain_frame) and mode == "reference"
    # Chained clips get no reference images (Seedance mutex), so the
    # continuity clause is their only outfit/framing anchor. In reference
    # mode the frame rides as @Image1 beside the refs instead.
    if chain_via_refs:
        chain_clause = f"\n{CHAIN_REFERENCE_LOCK}"
    elif chain_frame:
        chain_clause = f"\n{CHAIN_CONTINUITY_LOCK}"
    else:
        chain_clause = ""
    # A chained clip continues one shot: no "or the shot cuts cleanly".
    environment_lock = ENVIRONMENT_LOCK_CHAINED if chain_frame else ENVIRONMENT_LOCK
    static_camera = is_static_camera_direction(clip.visual_prompt)
    handoff_clause = (
        f"\n{HANDOFF_FRAMING_LOCK}"
        if followed_by_chained and not static_camera else ""
    )
    prompt = (
        f"{clip.visual_prompt}\n\n"
        f"{_inject_sentence_beats(normalized_vo)}"
        f"{emotive_clause}"
        f"{voice_clause}"
        f"{lip_sync_clause}"
        f"{STYLE_LOCK}\n"
        f"{environment_lock}"
        f"{chain_clause}"
        f"{handoff_clause}"
        f"{motion_addendum}"
        f"\n{SCENE_DIRECTION_AUTHORITY}"
    )
    payload: dict = {
        "prompt": prompt,
        "duration": clamp_duration_s(clip.duration_s),
        "resolution": resolution.lower(),
        "aspect_ratio": "9:16",
        "web_search": False,
    }
    # Seedance has two mutex pairs that share first_frame_url:
    #   first_frame_url ↔ reference_image_urls
    #   first_frame_url ↔ reference_video_urls
    # When a motion ref is supplied for this clip, the user explicitly
    # opted into that move — it wins over the auto-attached chain frame.
    # Identity falls back to reference_image_urls; the next clip's chain
    # picks up from this clip's last frame as usual.
    if chain_frame and not chain_via_refs:
        payload["first_frame_url"] = chain_frame
    else:
        if override_ref_urls:
            # Operator picked specific refs in Phase 2 — honor exactly.
            # Bypasses _select_refs's DOJO priority / category logic.
            refs = override_ref_urls[:MAX_REFS]
        else:
            refs = _select_refs(
                character_ref_urls, dojo_ref_urls, clip.setting_id,
                jewish_ref_urls=jewish_ref_urls,
            )
        if chain_via_refs:
            # The chain frame is @Image1 — it must keep the first seat.
            refs = ([chain_frame] + [r for r in refs if r != chain_frame])[:MAX_REFS]
        payload["reference_image_urls"] = refs
    if audio_url:
        payload["reference_audio_urls"] = [audio_url]
    if reference_video_url:
        payload["reference_video_urls"] = [reference_video_url]
    return payload


async def generate_clip(
    client: KieClient, clip: Clip,
    character_ref_urls: list[str], dojo_ref_urls: list[str],
    dest: Path,
    first_frame_url: Optional[str] = None,
    audio_url: Optional[str] = None,
    resolution: str = "720p",
    model: str = SEEDANCE_MODEL,
    reference_video_url: Optional[str] = None,
    jewish_ref_urls: Optional[list[str]] = None,
    chain_mode: Optional[str] = None,
    followed_by_chained: bool = False,
) -> Path:
    payload = build_seedance_input(
        clip, character_ref_urls, dojo_ref_urls,
        first_frame_url, audio_url, resolution,
        reference_video_url=reference_video_url,
        jewish_ref_urls=jewish_ref_urls,
        chain_mode=chain_mode,
        followed_by_chained=followed_by_chained,
    )
    task_id = await client.create_task(model, payload)
    urls, _meta = await client.poll_task(task_id)
    await client.download(urls[0], dest)
    return dest


async def generate_clip_with_meta(
    client: KieClient, clip,
    character_ref_urls: list[str], dojo_ref_urls: list[str],
    dest: Path,
    first_frame_url: Optional[str] = None,
    audio_url: Optional[str] = None,
    resolution: str = "720p",
    model: str = SEEDANCE_MODEL,
    reference_video_url: Optional[str] = None,
    jewish_ref_urls: Optional[list[str]] = None,
    override_ref_urls: Optional[list[str]] = None,
    resume_task_id: Optional[str] = None,
    on_task_created: Optional[
        Callable[[str], Union[None, Awaitable[Any]]]
    ] = None,
    on_unsaved: Optional[
        Callable[[str, Optional[dict], BaseException], None]
    ] = None,
    chain_mode: Optional[str] = None,
    on_request_sent: Optional[Callable[[str, dict], None]] = None,
    followed_by_chained: bool = False,
) -> tuple[Path, dict, str]:
    """Same as generate_clip but also returns Kie's task metadata so the
    caller can extract real cost (credits_consumed / costCredits / etc).

    If override_ref_urls is non-empty, it bypasses the char/dojo/jewish
    selection and goes directly into Seedance's reference_image_urls.
    Used to honor the operator's per-clip ref picks from Phase 2.

    If resume_task_id is provided, skips task creation and resumes polling
    that task (resume path for recovering already-billed renders).

    If on_task_created is provided, it is called with the new task_id
    right after create_task and BEFORE polling (sync or async). This is
    the caller's hook to persist the task_id so a worker that dies
    mid-poll can resume the already-billed task. Not called on the
    resume path (the task_id is already persisted). Exceptions from the
    callback propagate — callers that want best-effort must catch.

    If polling or downloading fails after the task exists (Kie has billed),
    on_unsaved(task_id, kie_meta_or_None, error) is called best-effort —
    the caller's hook to leave a recovery trail (see
    kie_task_persist.log_paid_render_unsaved) — and KieRenderNotSaved is
    raised carrying the task_id. A definitive Kie failure (KieTaskFailed)
    propagates unchanged: there is no render to recover.

    chain_mode overrides SEEDANCE_CHAIN_MODE for this call (see CHAIN_MODE).
    on_request_sent(task_id, payload) is called best-effort right after
    task creation so the caller can log what Seedance was actually sent;
    its exceptions are swallowed.
    followed_by_chained appends HANDOFF_FRAMING_LOCK: the next clip will
    chain from this clip's last frame, so it must end waist-up.

    Returns (dest_path, kie_meta, task_id).
    """
    if resume_task_id:
        print(f"[kie_client] resuming task {resume_task_id} for clip {clip.index}")
        task_id = resume_task_id
    else:
        payload = build_seedance_input(
            clip, character_ref_urls, dojo_ref_urls,
            first_frame_url, audio_url, resolution,
            reference_video_url=reference_video_url,
            jewish_ref_urls=jewish_ref_urls,
            override_ref_urls=override_ref_urls,
            chain_mode=chain_mode,
            followed_by_chained=followed_by_chained,
        )
        task_id = await client.create_task(model, payload)
        if on_task_created is not None:
            maybe_awaitable = on_task_created(task_id)
            if inspect.isawaitable(maybe_awaitable):
                await maybe_awaitable
        if on_request_sent is not None:
            try:
                on_request_sent(task_id, payload)
            except Exception as hook_err:
                print(f"[kie] on_request_sent failed (ignored): {hook_err}")

    meta: Optional[dict] = None
    try:
        urls, meta = await client.poll_task(task_id)
        await client.download(urls[0], dest)
    except KieTaskFailed:
        raise
    except Exception as err:
        if on_unsaved is not None:
            try:
                on_unsaved(task_id, meta, err)
            except Exception as cb_err:  # recovery logging must not mask err
                print(f"[kie_client] on_unsaved hook failed: {cb_err!r}")
        raise KieRenderNotSaved(task_id, kie_result_urls(meta), err) from err
    return dest, meta, task_id
