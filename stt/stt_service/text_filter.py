"""Whisper hallucination filter: collapse repeats, never delete real speech.

Rules (plan, Global Constraints):
- a run of >= 6 identical characters collapses to 3 (digits are left alone: "1000000" is a number);
- a 1-3-word group repeated >= 8 times in a row collapses to 2 copies;
- a segment is dropped only when the collapsed text is one syllable repeated (>= 3 times, "하하하") with
  no spaces ("네 네 네" is three real replies and stays),
  or when it equals the previous kept segment and is longer than 8 characters.
"""
import re

CHAR_RUN = re.compile(r"(\D)\1{5,}")
PUNCT = re.compile(r"[^\w]", re.UNICODE)
MAX_GROUP_WORDS = 3
MIN_GROUP_REPEATS = 8
DUP_MIN_CHARS = 8


def _norm_word(w):
    return PUNCT.sub("", w)


def collapse(text):
    text = CHAR_RUN.sub(lambda m: m.group(1) * 3, text)
    words = text.split()
    keys = [_norm_word(w) for w in words]
    out, i = [], 0
    while i < len(words):
        hit = None
        for g in range(1, MAX_GROUP_WORDS + 1):
            unit = keys[i:i + g]
            if len(unit) < g:
                break
            reps = 1
            while keys[i + reps * g: i + (reps + 1) * g] == unit:
                reps += 1
            if reps >= MIN_GROUP_REPEATS:
                hit = (g, reps)
                break
        if hit:
            g, reps = hit
            out.extend(words[i:i + g] * 2)
            i += g * reps
        else:
            out.append(words[i])
            i += 1
    return " ".join(out)


def _is_repeated_syllable(text):
    if any(ch.isspace() for ch in text):  # "네 네 네" / "응 응 응" are separate real replies
        return False
    s = PUNCT.sub("", text)
    return len(s) >= 3 and len(set(s)) == 1


def clean_segments(segments, prev_text=None):
    """Return filtered copies of segments ({startMs, endMs, text, ...}); unchanged ones are returned as-is."""
    out = []
    prev = prev_text
    for seg in segments:
        text = collapse(seg["text"].strip())
        if not text or _is_repeated_syllable(text):
            continue
        if prev is not None and text == prev and len(text) > DUP_MIN_CHARS:
            continue
        prev = text
        out.append(seg if text == seg["text"] else {**seg, "text": text})
    return out
