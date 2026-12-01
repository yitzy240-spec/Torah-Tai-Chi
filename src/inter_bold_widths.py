"""Advance widths of the bundled Inter Bold, as thousandths of an em.

Used by the hook fitter so shrink/wrap decisions match the real glyph
widths libass will paint (CHAR_WIDTH_FRAC=0.62 is a conservative
average and was shrinking hooks more than needed). Summing advances
is a hair wider than real kerning, which is the safe direction.
"""
from __future__ import annotations

# ASCII 32-126 inclusive.
_ASCII_MILLI = (
    237, 338, 552, 649, 655, 1016, 672, 339, 377, 377, 559, 679, 334, 468, 334, 388,
    674, 431, 630, 646, 676, 622, 649, 582, 651, 649, 334, 343, 679, 679, 679, 560,
    1016, 747, 662, 740, 722, 607, 587, 750, 747, 281, 584, 719, 565, 932, 762, 771,
    648, 777, 657, 655, 667, 732, 747, 1038, 738, 731, 664, 377, 388, 377, 487, 476,
    365, 581, 630, 588, 630, 596, 398, 632, 623, 271, 271, 580, 271, 913, 623, 613,
    630, 630, 407, 560, 366, 623, 600, 850, 580, 602, 573, 469, 372, 469, 679,
)

# Common hook punctuation outside ASCII.
_EXTRA_MILLI = {
    8212: 1000,  # —
    8211: 500,  # –
    8216: 311,  # ‘
    8217: 311,  # ’
    8220: 540,  # “
    8221: 532,  # ”
    8230: 1002,  # …
    8226: 474,  # •
    191: 560,  # ¿
    161: 338,  # ¡
}

FALLBACK_EM = 0.62  # unknown glyphs: the conservative average


def advance_em(ch: str) -> float:
    if not ch:
        return 0.0
    cp = ord(ch)
    if 32 <= cp <= 126:
        return _ASCII_MILLI[cp - 32] / 1000.0
    if cp in _EXTRA_MILLI:
        return _EXTRA_MILLI[cp] / 1000.0
    return FALLBACK_EM


def text_width_px(text: str, font_size: int | float) -> float:
    """Advance-sum width in pixels at this font size."""
    if not text or font_size <= 0:
        return 0.0
    return sum(advance_em(ch) for ch in text) * float(font_size)

