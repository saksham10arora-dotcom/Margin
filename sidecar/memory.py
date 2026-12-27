"""What you still remember of it.

Every note already ends with questions ("Check yourself") and definitions ("Key
terms"), and hardly anyone opens the note again to use them: flashcards needed
a click and a model, and 2 of 138 real lectures ever got them. So the cards are
read straight out of the notes, for every lecture, with nothing to press and no
model to wait for; a topic with neither gets one that asks you to explain it.

How well you know a topic is what the research says you would recall of it
today: FSRS (the scheduler Anki uses), from your own answers. There is no
streak and no daily quota. A topic you were never asked about is not "forgotten",
it is untested, and says so.

Your answers are the one thing here that cannot be rebuilt, so they are only
ever appended, one line each, to `~/.margin/reviews.jsonl`.
"""
from __future__ import annotations

import hashlib
import json
import math
import re
import threading
import time
from pathlib import Path

from sidecar import compose as C
from sidecar import library, sessions, shelf

DAY = 86400.0
FORGOT, SHAKY, KNEW = 1, 2, 3
_FACTOR, _DECAY = 19 / 81, -0.5
# FSRS-5's published defaults, fitted on hundreds of millions of reviews.
W = (0.40255, 1.18385, 3.173, 15.69105, 7.1949, 0.5345, 1.4604, 0.0046, 1.54575, 0.1192, 1.01925, 1.9395, 0.11, 0.29605,
     2.2698, 0.2315, 2.9898, 0.51655, 0.6621)
_lock = threading.Lock()


# --- how memory fades --------------------------------------------------------------------------

def recall(stability: float, days: float) -> float:
    """The chance you still recall it `days` after last seeing it."""
    return (1 + _FACTOR * max(0.0, days) / stability) ** _DECAY


def after(state: tuple[float, float] | None, grade: int, days: float) -> tuple[float, float]:
    """(stability in days, difficulty 1-10) after an answer."""
    def first_difficulty(g):
        return W[4] - math.exp(W[5] * (g - 1)) + 1

    def bound(d):
        return min(10.0, max(1.0, d))

    if state is None:
        return W[grade - 1], bound(first_difficulty(grade))
    s, d = state
    d2 = bound(W[7] * first_difficulty(4) + (1 - W[7]) * (d - W[6] * (grade - 3) * (10 - d) / 9))
    if days < 0.5:  # asked again the same day: a little, not a full spacing effect
        return max(0.1, s * math.exp(W[17] * (grade - 3 + W[18]))), d2
    r = recall(s, days)
    if grade == FORGOT:
        return max(0.1, min(s, W[11] * d ** -W[12] * ((s + 1) ** W[13] - 1) * math.exp(W[14] * (1 - r)))), d2
    hard = W[15] if grade == SHAKY else 1.0
    return s * (1 + math.exp(W[8]) * (11 - d) * s ** -W[9] * (math.exp(W[10] * (1 - r)) - 1) * hard), d2


# --- cards, read out of the notes ----------------------------------------------------------------

_QUESTION = re.compile(r"^> \[!question\][-+]?[ \t]*(.+)\n((?:>.*\n?)*)", re.MULTILINE)
_TERM = re.compile(r"^[-*] \*\*(.+?)\*\*[ \t]*[:：][ \t]*(.+)$", re.MULTILINE)
_cards: dict[str, tuple[tuple, list[dict]]] = {}


def _bag(text: str) -> set[str]:
    return {shelf._stem(w) for w in shelf.words(shelf.plain(text))}


def card_id(key: str, front: str) -> str:
    return hashlib.sha1(f"{key}|{' '.join(shelf._WORD.findall(front.lower()))}".encode()).hexdigest()[:12]


def note_cards(key: str, note: str) -> list[dict]:
    """A note's cards, each filed under the topic of the lecture it is about."""
    _, parts = shelf.note_parts(note)
    timed = [p for p in parts if p["t"] is not None and not C._end_name(p["title"])]
    bags = [(_bag(p["title"]), _bag(p["text"])) for p in timed]
    found = []
    for part in parts:
        name = C._end_name(part["title"])
        if name == "Check yourself":
            for m in _QUESTION.finditer(part["raw"] + "\n"):
                back = "\n".join(re.sub(r"^> ?", "", line) for line in m.group(2).splitlines()).strip()
                if back:
                    found.append(("question", m.group(1).strip(), back))
        elif name == "Key terms":
            for m in _TERM.finditer(part["raw"]):
                found.append(("term", m.group(1).strip().rstrip(":"), m.group(2).strip()))
    cards, asked = [], set()
    for kind, front, back in found:
        want_front, want = _bag(front), _bag(f"{front} {back}")
        best, topic = 0.0, None
        for part, (title, body) in zip(timed, bags):
            score = 3 * len(want_front & title) + 2 * len(want_front & body) + len(want & (title | body))
            if score > best:
                best, topic = score, part
        if best < 3:
            topic = None
        tid = shelf.topic_id(key, topic["title"]) if topic else None
        asked.add(tid)
        cards.append({"id": card_id(key, front), "key": key, "kind": kind, "topic": tid,
                      "topic_title": topic["title"] if topic else None, "t": topic["t"] if topic else None,
                      "front": front, "back": back})
    for part in timed:
        tid = shelf.topic_id(key, part["title"])
        if tid not in asked:
            cards.append({**explain_card(key, part["title"], part["t"], part["raw"])})
    return cards


def explain_card(key: str, title: str, t: float | None, body: str) -> dict:
    """For a topic with no question of its own: say it in your words, then check."""
    text = shelf._FENCE.sub("", shelf._EMBED.sub("", body))
    text = re.sub(r"\n{3,}", "\n\n", text).strip()
    if len(text) > 1100:
        text = text[:1100].rsplit("\n\n", 1)[0].rstrip()
    tid = shelf.topic_id(key, title)
    return {"id": f"x{tid[1:]}", "key": key, "kind": "explain", "topic": tid, "topic_title": title, "t": t,
            "front": title, "back": text}


def cards(vault: Path, keys: list[str] | None = None) -> list[dict]:
    wanted = None if keys is None else set(keys)
    out = []
    for lecture in shelf.lectures(vault):
        if not lecture["note"] or (wanted is not None and lecture["key"] not in wanted):
            continue
        path = vault / lecture["note"]
        try:
            st = path.stat()
        except OSError:
            continue
        stamp = (str(path), st.st_mtime_ns, st.st_size)
        if _cards.get(lecture["key"], (None,))[0] != stamp:
            _cards[lecture["key"]] = (stamp, note_cards(lecture["key"], path.read_text()))
        out += _cards[lecture["key"]][1]
    return out


# --- your answers ---------------------------------------------------------------------------------

def log_path() -> Path:
    return sessions.SESSIONS_ROOT.parent / "reviews.jsonl"


def record(card: dict, grade: int, at: float | None = None, how: str = "card") -> None:
    line = json.dumps({"id": card["id"], "key": card["key"], "topic": card.get("topic"), "grade": grade,
                       "at": round(at or time.time(), 1), "how": how, "front": card["front"][:200]}, ensure_ascii=False)
    path = log_path()
    with _lock:
        path.parent.mkdir(parents=True, exist_ok=True)
        whole = not path.exists() or path.stat().st_size == 0 or path.read_bytes()[-1:] == b"\n"
        with path.open("a") as f:
            f.write(("" if whole else "\n") + line + "\n")


def answers() -> list[dict]:
    out = []
    path = log_path()
    for line in path.read_text().splitlines() if path.exists() else []:
        try:
            entry = json.loads(line)
            if entry["grade"] in (1, 2, 3):
                out.append(entry)
        except (ValueError, KeyError, TypeError):
            continue  # a half written last line never costs the rest
    return sorted(out, key=lambda e: e["at"])


def states(vault: Path) -> dict[str, dict]:
    """What each card you were ever asked is worth now: {id: s, d, last, n, grade, topic}.

    A rewritten note words its questions anew. What you answered about the old
    wording still counts: it moves to the closest question of the same lecture,
    or, with none close, stays with the topic."""
    log = answers()
    if not log:
        return {}
    now_cards = cards(vault)
    ids = {c["id"]: c for c in now_cards}
    by_key: dict[str, list[dict]] = {}
    for c in now_cards:
        by_key.setdefault(c["key"], []).append(c)
    moved: dict[str, str] = {}
    for e in log:
        if e["id"] in ids or e["id"] in moved:
            continue
        was = _bag(e.get("front", ""))
        best = max(by_key.get(e["key"], []), key=lambda c: len(was & _bag(c["front"])) / max(1, len(was | _bag(c["front"]))),
                   default=None)
        close = best and len(was & _bag(best["front"])) / max(1, len(was | _bag(best["front"]))) >= 0.6
        moved[e["id"]] = best["id"] if close else e["id"]
    out: dict[str, dict] = {}
    for e in log:
        cid = moved.get(e["id"], e["id"])
        old = out.get(cid)
        s, d = after((old["s"], old["d"]) if old else None, e["grade"], (e["at"] - old["last"]) / DAY if old else 0)
        out[cid] = {"s": round(s, 3), "d": round(d, 2), "last": e["at"], "n": (old["n"] if old else 0) + 1,
                    "topic": ids[cid]["topic"] if cid in ids else e.get("topic"), "key": e["key"], "grade": e["grade"]}
    return out


def due(vault: Path, keys: list[str] | None = None, topic: str | None = None, by: float | None = None,
        limit: int = 12, now: float | None = None) -> list[dict]:
    """What to ask next. What you would have lost by `by` (your exam; now, if
    you have none) comes first, weakest first, then what you were never asked,
    one topic at a time across the lectures rather than one lecture to the end."""
    now = now or time.time()
    by = max(now, by or now)
    known = states(vault)
    seen, new = [], []
    for card in cards(vault, keys):
        if topic and card["topic"] != topic:
            continue
        state = known.get(card["id"])
        if state is None:
            new.append(card)
            continue
        chance = recall(state["s"], (by - state["last"]) / DAY)
        if state["grade"] == FORGOT:  # you do not know it because you were just told it
            chance = min(chance, 0.3)
        if topic or chance < 0.9:
            seen.append((chance, {**card, "chance": round(chance, 3), "n": state["n"]}))
    seen.sort(key=lambda x: x[0])
    fresh, turn = [], {}
    order = {"question": 0, "explain": 1, "term": 2}
    for card in sorted(new, key=lambda c: order[c["kind"]]):
        spot = (card["key"], card["topic"])
        turn[spot] = turn.get(spot, 0) + 1
        fresh.append((order[card["kind"]] + turn[spot], card))
    fresh.sort(key=lambda x: x[0])
    return [c for _, c in seen][:limit] + [c for _, c in fresh][:max(0, limit - len(seen))]


def find(vault: Path, card: str, key: str | None = None) -> dict | None:
    return next((c for c in cards(vault, [key] if key else None) if c["id"] == card), None)


def topic_card(vault: Path, topic: str) -> dict | None:
    """The card a graded exam answer counts towards: the topic as a whole."""
    row = next((t for t in shelf.topics(vault) if t["id"] == topic), None)
    return explain_card(row["key"], row["title"], row["t"], row["body"]) if row else None
