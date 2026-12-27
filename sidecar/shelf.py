"""Everything you have watched, as one searchable shelf.

A lecture used to be an island: its note, its transcript and its slides could
only be reached from that lecture. Before an exam you watch five teachers on
the same unit, and the question is never "what did lecture 3 say" but "who
explained the banker's algorithm, and where".

This keeps one small SQLite index (full-text search, built in to Python) over
every note, every transcript and your own notes, in pieces that each know their
lecture and their moment. It is derived: delete `~/.margin/library.db` and it is
rebuilt from the sessions and the vault in a few seconds. Only what changed is
read again, so it is brought up to date before every search.
"""
from __future__ import annotations

import hashlib
import logging
import re
import sqlite3
import threading
import time
from contextlib import contextmanager
from pathlib import Path

from sidecar import compose as C
from sidecar import library, sessions

logger = logging.getLogger("margin.shelf")

FORMAT = 3                 # raise it and every index is rebuilt
SAID_SECONDS = 75          # a transcript piece: long enough to hold an explanation
PIECE_CHARS = 2600         # a note section longer than this is split at a paragraph
REFRESH_EVERY = 4.0        # seconds; typing in the search box does not rescan the disk each key
# `Mn`/`Mc` keep Devanagari vowel signs inside words; without them "डेडलॉक" is
# cut into single letters. Stemming so "deadlocks" finds "deadlock".
TOKENIZER = "porter unicode61 remove_diacritics 0 categories 'L* N* Co Mn Mc'"
WEIGHT = {"mine": 1.35, "note": 1.25, "gist": 1.0, "said": 0.85}

_guard = threading.RLock()
_checked: dict[str, float] = {}

STOP = frozenset("""a an the and or of to in on at is are was were be been it its this that these those for from with by as
what which who whom whose when where why how do does did can could should would will shall may might must i me my we our you your
he she they them his her their not no yes if then than so such about into over under between vs versus explain tell define
describe give write show mean means meaning please example examples difference
kya hai hain tha thi the ka ki ke ko se me mein main par pe aur ya kaise kaisa kaisi kyu kyun kyon kab kaha kahan kaun kis kisi
batao bata samjhao samjha do de dena karo kar karna karte hota hote hoti ho raha rahe rahi wala wali wale ek bhi hi to toh na nahi
yeh ye woh wo iska uska iske uske matlab
क्या है हैं था थी थे का की के को से में पर और या कैसे क्यों कब कहाँ कौन एक भी ही तो न नहीं यह ये वह वो हो होता होती होते""".split())

_WORD = re.compile(r"[^\W_][\w\u0900-\u097f]*", re.UNICODE)


def db_path() -> Path:
    return sessions.SESSIONS_ROOT.parent / "library.db"


@contextmanager
def _open():
    path = db_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    with _guard:
        db = sqlite3.connect(path, timeout=20)
        db.row_factory = sqlite3.Row
        try:
            if db.execute("PRAGMA user_version").fetchone()[0] != FORMAT:
                db.executescript(f"""
                    DROP TABLE IF EXISTS lectures; DROP TABLE IF EXISTS pieces; DROP TABLE IF EXISTS topics;
                    CREATE TABLE lectures(key TEXT PRIMARY KEY, title TEXT, course TEXT, course_id TEXT, section TEXT, place INTEGER,
                        platform TEXT, lecture_id TEXT, url TEXT, author TEXT, duration REAL, watched REAL, slides INTEGER,
                        note TEXT, gist TEXT, stamp TEXT, last REAL);
                    CREATE VIRTUAL TABLE pieces USING fts5(head, body, lecture, key UNINDEXED, kind UNINDEXED, t UNINDEXED,
                        t_end UNINDEXED, slide UNINDEXED, topic UNINDEXED, tokenize="{TOKENIZER}");
                    CREATE TABLE topics(id TEXT PRIMARY KEY, key TEXT, title TEXT, t REAL, body TEXT, place INTEGER);
                    PRAGMA user_version = {FORMAT};""")
            yield db
            db.commit()
        finally:
            db.close()


# --- reading a note ------------------------------------------------------------------------

_FENCE = re.compile(r"```mermaid\n.*?```", re.DOTALL)
_EMBED = re.compile(r"!\[\[(?:assets/)?([^\]|]+)(?:\|\d+)?\]\]")
_TIME_LINK = re.compile(r"\[(\d{1,2}:\d{2}(?::\d{2})?)\](?:\([^)]*\))?")
_LINK = re.compile(r"\[([^\]]+)\]\((?:https?|obsidian)[^)]*\)")
_SLIDE_ID = re.compile(r"-(S\d{3,4})\.jpg$")


def topic_id(key: str, title: str) -> str:
    return hashlib.sha1(f"{key}|{' '.join(_WORD.findall(title.lower()))}".encode()).hexdigest()[:12]


def plain(markdown: str) -> str:
    """A section's words: no pictures, diagrams, link targets or callout marks."""
    text = _FENCE.sub("", markdown)
    text = _EMBED.sub("", text)
    text = _TIME_LINK.sub("", text)
    text = _LINK.sub(r"\1", text)
    text = re.sub(r"%%.*?%%", "", text, flags=re.DOTALL)
    text = re.sub(r"^> ?(?:\[![\w-]+\][-+]? ?)?", "", text, flags=re.MULTILINE)
    return re.sub(r"\n{3,}", "\n\n", text).strip()


def note_parts(note: str) -> tuple[str, list[dict]]:
    """(the one-breath summary, its sections): title, moment, text, first slide."""
    body = re.sub(r"\A---\n.*?\n---\n", "", note, flags=re.DOTALL)
    chunks = re.split(r"^## (.+)$", body, flags=re.MULTILINE)
    breath = re.search(r"^> \[!abstract\][^\n]*\n((?:>[^\n]*\n)*)", chunks[0], re.MULTILINE)
    parts = []
    for heading, text in zip(chunks[1::2], chunks[2::2]):
        at = C._HEADING_TIME.search(heading)
        t = None
        if at:
            nums = [int(x) for x in at.groups() if x is not None]
            t = nums[0] * 60 + nums[1] if len(nums) == 2 else nums[0] * 3600 + nums[1] * 60 + nums[2]
        title = re.sub(r"\s+", " ", _TIME_LINK.sub("", heading)).strip(" *:·")
        embed = _EMBED.search(text)
        parts.append({"title": title, "t": t, "raw": text.strip(), "text": plain(text),
                      "slide": embed.group(1) if embed else None})
    return plain(breath.group(1)) if breath else "", parts


def _split(text: str, limit: int = PIECE_CHARS) -> list[str]:
    out, now = [], ""
    for para in re.split(r"\n\n+", text):
        if now and len(now) + len(para) > limit:
            out.append(now)
            now = ""
        now = f"{now}\n\n{para}".strip()
    return [*out, now] if now else out


def _said(cues: list[dict]) -> list[tuple[float, float, str]]:
    """The transcript in pieces of about SAID_SECONDS, cut between lines."""
    out: list[tuple[float, float, str]] = []
    now: list[dict] = []
    for cue in cues:
        if now and cue["start"] - now[0]["start"] >= SAID_SECONDS:
            out.append((now[0]["start"], now[-1]["end"], " ".join(c["text"] for c in now)))
            now = []
        now.append(cue)
    if now:
        out.append((now[0]["start"], now[-1]["end"], " ".join(c["text"] for c in now)))
    return out


# --- keeping it current ------------------------------------------------------------------------

def _stamp(session: sessions.Session, note: Path) -> str:
    bits = [str(note)]  # a renamed course or lecture moves its note
    for path in (note, session.root / "cues.json", session.root / "mine.json", session.root / "meta.json",
                 session.root / "watched.json", session.root / "frames.json"):
        try:
            st = path.stat()
            bits.append(f"{st.st_mtime_ns}:{st.st_size}")
        except OSError:
            bits.append("-")
    return hashlib.sha1("|".join(bits).encode()).hexdigest()


def _twins(found: list[tuple[sessions.Session, dict, Path]]) -> set[str]:
    """The same video captured twice (on its own, and from a playlist) by an
    older Margin: only the fuller one is on the shelf, or every answer from it
    would come up twice."""
    best: dict[tuple, tuple] = {}
    hidden = set()
    for session, meta, note in found:
        if meta.get("platform") != "youtube" or not meta.get("lecture_id"):
            continue
        video = meta["lecture_id"]
        rank = (note.exists(), sessions.covered_seconds(session.watched), session.key)
        if video in best:
            hidden.add(min(best[video], rank)[2])
        best[video] = max(best.get(video, rank), rank)
    return hidden


def refresh(vault: Path, force: bool = False) -> int:
    """Read again whatever changed since last time. Returns how many lectures did."""
    name = str(db_path())
    if not force and time.time() - _checked.get(name, 0) < REFRESH_EVERY:
        return 0
    changed = 0
    with _open() as db:
        found = []
        for session in sessions.all_sessions():
            meta = session.meta
            if meta:
                found.append((session, meta, library.lecture_note_path(vault, meta)))
        hidden = _twins(found)
        known = {r["key"]: r["stamp"] for r in db.execute("SELECT key, stamp FROM lectures")}
        here = set()
        for session, meta, note in found:
            if session.key in hidden:
                continue
            here.add(session.key)
            stamp = _stamp(session, note)
            if known.get(session.key) == stamp:
                continue
            try:
                _read(db, vault, session, meta, note, stamp)
                changed += 1
            except Exception:  # noqa: BLE001 -- one unreadable lecture must not hide the others
                logger.exception("Could not put %s on the shelf", session.key)
        for key in set(known) - here:
            _forget(db, key)
            changed += 1
    _checked[name] = time.time()
    return changed


def _forget(db: sqlite3.Connection, key: str) -> None:
    for table in ("lectures", "pieces", "topics"):
        db.execute(f"DELETE FROM {table} WHERE key = ?", (key,))


def _read(db: sqlite3.Connection, vault: Path, session: sessions.Session, meta: dict, note: Path, stamp: str) -> None:
    key = session.key
    _forget(db, key)
    title = meta.get("lecture_title") or "Untitled lecture"
    text = note.read_text() if note.exists() else ""
    fm = C.read_frontmatter(note) if text else {}
    rows = []
    breath, parts = note_parts(text) if text else ("", [])
    if breath:
        rows.append(("In one breath", breath, title, key, "gist", None, None, None, None))
    place = 0
    for i, part in enumerate(parts):
        ending = C._end_name(part["title"])
        if ending in ("Key terms", "Check yourself", "In code") or part["title"] == "My notes":
            continue  # cards are made of the first two (memory.py); your notes come from the session, below
        tid = None
        if part["t"] is not None and not ending:
            place += 1
            tid = topic_id(key, part["title"])
            db.execute("INSERT OR REPLACE INTO topics VALUES(?,?,?,?,?,?)", (tid, key, part["title"], part["t"], part["raw"], place))
        after = next((p["t"] for p in parts[i + 1:] if p["t"] is not None), None)
        slide = part["slide"] and f"{note.parent.relative_to(vault).as_posix()}/assets/{part['slide']}"
        for piece in _split(part["text"]):
            rows.append((part["title"], piece, title, key, "note", part["t"], after, slide, tid))
    for start, end, words in _said(session.cues):
        rows.append(("", words, title, key, "said", start, end, None, None))
    for entry in session.mine:
        words = "\n".join(x for x in (entry.get("quote"), entry.get("text"), entry.get("transcript")) if x)
        if words:
            rows.append((entry.get("where") or "My note", words, title, key, "mine", entry.get("t"), None, None, None))
    db.executemany("INSERT INTO pieces(head, body, lecture, key, kind, t, t_end, slide, topic) VALUES(?,?,?,?,?,?,?,?,?)", rows)
    newest = max((p.stat().st_mtime for p in (session.root / "watched.json", session.root / "mine.json", note) if p.exists()),
                 default=session.root.stat().st_mtime)
    db.execute("INSERT OR REPLACE INTO lectures VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (
        key, title, meta.get("course_title"), meta.get("course_id"), meta.get("section_title"), meta.get("lecture_index"),
        meta.get("platform"), meta.get("lecture_id"), meta.get("url"), meta.get("author"), meta.get("duration_sec"),
        sessions.covered_seconds(session.watched), len(session.frames),
        note.relative_to(vault).as_posix() if text else None, C.tidy_gist(str(fm.get("gist") or "")) or None, stamp, newest))


# --- asking it ------------------------------------------------------------------------------

def words(question: str) -> list[str]:
    """The words of a question worth looking for, in order, once each."""
    found = [w.lower() for w in _WORD.findall(question)]
    useful = [w for w in found if w not in STOP and (len(w) > 1 or not w.isascii())]
    return list(dict.fromkeys(useful or [w for w in found if len(w) > 1]))[:24]


def _stem(word: str) -> str:
    return re.sub(r"(?:ing|edly|ed|es|s|ly)$", "", word) if word.isascii() and len(word) > 4 else word


def search(vault: Path, question: str, keys: list[str] | None = None, limit: int = 30, typing: bool = False) -> list[dict]:
    """The pieces that answer best, best first. Ranked by how rare the matching
    words are (bm25), how many of the question's words a piece has, and whether
    it is a written explanation or just the sentence being said. `typing`: the
    last word may be half typed."""
    refresh(vault)
    asked = words(question)
    if not asked:
        return []
    terms = [f'"{w}"' for w in asked]
    if typing and len(asked[-1]) > 2:
        terms[-1] += "*"
    where, args = "", []
    if keys is not None:
        where = f" AND key IN ({','.join('?' * len(keys))})"
        args = list(keys)
    with _open() as db:
        rows = db.execute(
            f"SELECT rowid AS id, *, bm25(pieces, 5.0, 1.0, 0.6) AS rank FROM pieces WHERE pieces MATCH ?{where} ORDER BY rank LIMIT 160",
            [" OR ".join(terms), *args]).fetchall()
        lectures = {r["key"]: dict(r) for r in db.execute("SELECT * FROM lectures")}
    # From the start of a word: "fault" is not in "default".
    stems = [re.compile(rf"(?<![^\W_]){re.escape(_stem(w))}") for w in asked]
    # The question's words side by side ("critical section") are its subject.
    pairs = [re.compile(rf"(?<![^\W_]){re.escape(_stem(a))}\w*\W{{1,3}}{re.escape(_stem(b))}") for a, b in zip(asked, asked[1:])]
    hits = []
    for row in rows:
        text = f"{row['head']} \n {row['body']} \n {row['lecture']}".lower()
        share = sum(bool(s.search(text)) for s in stems) / len(stems)
        together = sum(bool(p.search(text)) for p in pairs) / len(pairs) if pairs else 0
        hits.append({**{k: row[k] for k in ("id", "head", "body", "key", "kind", "t", "t_end", "slide", "topic")},
                     "share": share, "score": -row["rank"] * WEIGHT[row["kind"]] * (0.25 + share * share) * (1 + 0.8 * together),
                     "lecture": lectures.get(row["key"], {})})
    hits.sort(key=lambda h: -h["score"])
    return hits[:limit]


def snippet(body: str, question: str, width: int = 190) -> str:
    """The stretch of a piece around the question's words."""
    flat = re.sub(r"\s+", " ", re.sub(r"[*`#>|]+", " ", body)).strip()
    low = flat.lower()
    spots = sorted(i for w in map(_stem, words(question)) for i in [low.find(w)] if i >= 0)
    if not spots:
        return flat[:width].rstrip() + ("…" if len(flat) > width else "")
    # The start that has the most of the words after it.
    at = max(spots, key=lambda i: sum(i <= j < i + width for j in spots))
    start = max(0, at - 40)
    start = 0 if start < 25 else low.find(" ", start) + 1
    cut = flat[start:start + width]
    return ("…" if start else "") + cut.rstrip() + ("…" if start + width < len(flat) else "")


def lectures(vault: Path) -> list[dict]:
    refresh(vault)
    with _open() as db:
        return [dict(r) for r in db.execute("SELECT * FROM lectures")]


def topics(vault: Path, keys: list[str] | None = None) -> list[dict]:
    refresh(vault)
    with _open() as db:
        rows = [dict(r) for r in db.execute("SELECT * FROM topics ORDER BY key, place")]
    return rows if keys is None else [r for r in rows if r["key"] in set(keys)]


def around(key: str, t: float, seconds: float = 60) -> str:
    """What was being said at a moment of a lecture."""
    session = sessions.load_session(key)
    cues = session.cues if session else []
    return " ".join(c["text"] for c in cues if c["end"] >= t - seconds / 3 and c["start"] <= t + seconds)
