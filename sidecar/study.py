"""Study tools on top of a written note: the cheatsheet (once the crux, and
still called that in the code), answers from the lecture, and flashcards.

A note is for understanding a lecture once. These are for the weeks after:
the cheatsheet is the whole lecture as exam notes, timestamped, a question is answered from what was
actually said (with the moment to jump back to), and the flashcards are
quizzed in the panel before they ever need Anki.
"""
from __future__ import annotations

import re
from pathlib import Path

from sidecar import compose as C
from sidecar import asking, llm, shelf
from sidecar.anki_export import build_flashcard_prompt, cards_to_tsv, parse_flashcards, strip_note_chrome
from sidecar.sessions import Session, format_ts

CRUX_TITLE = "Cheatsheet"
# Our callout, and the blank line after it, so a new cheatsheet replaces an old
# one, or the crux an older note still has.
_CRUX_CALLOUT = re.compile(r"^> \[!tldr\]-? (?:The crux|Cheatsheet)[^\n]*\n(?:>[^\n]*\n)*\n?", re.MULTILINE)
_SHEET_CALLOUT = re.compile(r"^> \[!tldr\]-? Cheatsheet[^\n]*\n(?:>[^\n]*\n)*\n?", re.MULTILINE)
_BREATH = re.compile(r"^> \[!abstract\][^\n]*\n(?:>[^\n]*\n)*", re.MULTILINE)
MAX_ASK_TRANSCRIPT = 100_000

# --- the crux --------------------------------------------------------------------------


def crux_callout(crux: str) -> str:
    """The crux as a folded Obsidian callout: one click away, never in the way."""
    lines = [f"> {line}" if line.strip() else ">" for line in crux.strip().splitlines()]
    return f"> [!tldr]- {CRUX_TITLE}\n" + "\n".join(lines) + "\n"


def with_crux(note: str, crux: str) -> str:
    """The note with its crux right under "In one breath" (or before the first
    section), replacing a crux it already has."""
    note = _CRUX_CALLOUT.sub("", note)
    block = crux_callout(crux)
    breath = _BREATH.search(note)
    if breath:
        return note[:breath.end()] + "\n" + block + note[breath.end():]
    first = re.search(r"^## ", note, re.MULTILINE)
    if first:
        return note[:first.start()] + block + "\n" + note[first.start():]
    return note.rstrip() + "\n\n" + block


def crux_in_note(note: str) -> str | None:
    """The cheatsheet written into a note, if it has one (an old crux is not one)."""
    m = _SHEET_CALLOUT.search(note)
    if not m:
        return None
    lines = m.group(0).splitlines()[1:]
    return "\n".join(re.sub(r"^> ?", "", line) for line in lines).strip() or None


def make_crux(note: str, title: str) -> tuple[str, str]:
    """A cheatsheet from a note: one written before notes had one, or one an
    update gave new topics. Returns (cheatsheet, engine)."""
    prompt = (f'You are Margin. Below is a study note for the lecture "{title}". Write its cheatsheet.\n\n'
              f"{C.CRUX_RULES}\nWrite only the cheatsheet: no preamble, no heading, no closing remark. "
              f"Never use em dashes.\n\n<<<NOTE\n{strip_note_chrome(note)}\nNOTE>>>")
    raw, engine = llm.generate(prompt, max_tokens=12000, temperature=0.2)
    crux = C.parse_crux(f"<<<CRUX>>>\n{raw}\n<<<END>>>")
    if not crux:
        raise llm.EngineError("The model returned no cheatsheet.")
    return crux, engine


# --- asking the lecture ------------------------------------------------------------------

ASK_RULES = """You are Margin, answering a student's question about one lecture they watched,
"{title}", from the lecture itself: its transcript (times in [mm:ss]) and the study note written from it.
- Answer directly, in 30 to 150 words, in plain language. Formulas in KaTeX.
- Say where the lecture explains it with the time, written exactly like [04:12], so they can jump back.
- If the lecture does not cover it, say so in one sentence first. Then you may add at most two
  sentences of general help, starting with "Not from the lecture:".
- No preamble ("Great question"), no heading, no em dashes.
- {language}"""

# The two things you want while it is playing, one click each.
EXPLAIN = """You are Margin, sitting next to a student who is watching the lecture "{title}" and has just pressed
"Explain this" at [{now}]. Below is what was being said and, if there is one, the slide on the screen.
- Explain the idea being taught at that moment, not the whole lecture: 60 to 140 words, plainer than the lecturer said it.
- Start with the idea itself. Then what makes it click: a small concrete example, or numbers worked through.
- If it rests on something said earlier or that a student may lack, give that in one sentence.
- If the lecturer slipped or the slide is wrong, say so.
- Formulas in KaTeX, code in fences. No preamble, no heading, no em dashes. Never describe the slide or say "the lecturer is".
- {language}"""

MISSED = """You are Margin. A student watching the lecture "{title}" looked away and pressed "What did I miss?" at [{now}].
Below is what was said from [{since}] until then.
- Catch them up in 3 to 6 short bullets, in order, each starting with its time exactly like [04:12]: what was taught, with the actual
  definition, formula, command or number, never "the lecturer discussed X".
- Then one line, "Now:", saying what is being explained at this moment, so they can follow on.
- Leave out jokes, greetings and housekeeping, but keep anything said about the exam or an assignment.
- Formulas in KaTeX. No preamble, no heading, no em dashes.
- {language}"""

EXPLAIN_BACK = 150      # seconds of speech before the moment
MISSED_BACK = 300


def _spoken(session: Session, start: float, end: float) -> str:
    return session.transcript_text(cues=[c for c in session.cues if start <= c["start"] <= end])


def _on_screen(session: Session, at: float) -> list[llm.Picture]:
    """The slide that was up at a moment, if one was kept from around then."""
    near = max((f for f in session.frames if f["t"] <= at + 3), key=lambda f: f["t"], default=None)
    path = session.root / "frames" / near["file"] if near else None
    if not path or at - max(near["t"], near.get("t_last", near["t"])) > 120 or not path.exists():
        return []
    return [llm.Picture(f"the slide at {format_ts(near['t'])}", path.read_bytes(), "image/jpeg")]


def help_now(session: Session, kind: str, at: float) -> tuple[str, str]:
    """"Explain this" and "What did I miss?", at the moment being watched."""
    title = session.meta.get("lecture_title") or "this lecture"
    back = EXPLAIN_BACK if kind == "explain" else MISSED_BACK
    said = _spoken(session, at - back, at + 8)
    pictures = _on_screen(session, at)
    if not said and not pictures:
        raise ValueError("Margin has not heard or seen anything around here yet. Let it play for a moment.")
    # The lecture may be in Hindi while the notes are in English, so the answer is too.
    rules = (EXPLAIN if kind == "explain" else MISSED).format(
        title=title, now=format_ts(at), since=format_ts(max(0, at - back)), language="Answer in English, whatever language the lecture is in.")
    raw, engine = llm.quick(f"{rules}\n\n<<<SAID\n{said or '(nothing was heard)'}\nSAID>>>", pictures, max_tokens=1500, temperature=0.2)
    return _finished(raw, session), engine


def _finished(raw: str, session: Session) -> str:
    return C.link_timestamps(C.tidy_typography(C.remove_em_dashes(C._strip_fence(raw))).strip(), session.meta)


def ask(session: Session, note: str | None, question: str, at: float | None = None, vault: Path | None = None) -> tuple[str, str]:
    """An answer from the lecture, with its moments linked. Returns (answer, engine)."""
    meta = session.meta
    transcript = session.transcript_text()
    if len(transcript) > MAX_ASK_TRANSCRIPT and vault:
        # A three-hour lecture does not fit. Its opening, and the places that are
        # about the question: the middle used to be cut out, answers and all.
        places = sorted({round(h["t"]) for h in shelf.search(vault, question, [session.key], limit=16) if h["t"] is not None})
        transcript = "\n[...]\n".join([transcript[:MAX_ASK_TRANSCRIPT // 6], *(_spoken(session, t - 45, t + 150) for t in places)])
    if len(transcript) > MAX_ASK_TRANSCRIPT:
        half = MAX_ASK_TRANSCRIPT // 2
        transcript = transcript[:half] + "\n[... middle trimmed ...]\n" + transcript[-half:]
    if not transcript and not note:
        raise ValueError("Nothing to answer from yet: no transcript and no note for this lecture.")
    now = f"\nThe student is at [{format_ts(at)}] now: \"this\" and \"he\" mean what is said and shown there.\n<<<NOW\n{_spoken(session, at - 90, at + 8)}\nNOW>>>\n" if at is not None else ""
    prompt = (ASK_RULES.format(title=meta.get("lecture_title") or "this lecture", language=asking.language(question))
              + f"\n\nQuestion: {question.strip()}\n{now}\n<<<TRANSCRIPT\n{transcript or '(none)'}\nTRANSCRIPT>>>\n"
              + (f"\n<<<NOTE\n{strip_note_chrome(note)}\nNOTE>>>\n" if note else ""))
    raw, engine = llm.quick(prompt, _on_screen(session, at) if at is not None else None, max_tokens=1500, temperature=0.2)
    return _finished(raw, session), engine


# --- flashcards -----------------------------------------------------------------------------


def make_cards(note: str, title: str, tags: str = "margin") -> dict:
    """Flashcards from a note, as cards to quiz in the panel and a file for Anki."""
    raw, engine = llm.generate(build_flashcard_prompt(note, title), max_tokens=8000, temperature=0.3)
    cards = parse_flashcards(raw)
    if not cards:
        raise llm.EngineError("The model returned no usable flashcards.")
    return {"cards": [{"front": c.front, "back": c.back} for c in cards],
            "tsv": cards_to_tsv(cards, tags=tags), "engine": engine}
