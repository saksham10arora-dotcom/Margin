"""Everything you have watched: found, asked, and remembered."""
import base64
import io
import json
import time

import numpy as np
import pytest
from PIL import Image, ImageDraw

from sidecar import asking, llm, memory, sessions, shelf, study
from sidecar.tests.test_pipeline_api import client  # noqa: F401 (fixture)

NOTE = """---
title: Deadlocks
gist: Four conditions and one algorithm.
---
# 3 · Deadlocks

> [!abstract] In one breath
> A deadlock needs four conditions at once.

## The four conditions [02:00]
**Circular wait** is a closed chain of processes, each waiting for the next.
![[assets/3-S002.jpg]]

## Banker's algorithm [10:00]
It grants a request only when the state stays safe.

## Resource graph [15:30]
An edge from a resource to a process is an allocation.

## Key terms
- **Safe state**: some order lets every process finish.

## Check yourself
> [!question]- Why does breaking circular wait prevent a deadlock?
> Without the closed chain, some process can always finish.
"""


@pytest.fixture(autouse=True)
def _as_the_extension(client):  # noqa: F811
    client[0].headers["X-Margin"] = "1"


def _lecture(api, vault, video="abc123", title="Deadlocks", note=NOTE, course="OS", said=None):
    meta = {"platform": "youtube", "course_id": f"yt-{course}", "course_title": course, "lecture_id": video, "lecture_title": title,
            "lecture_index": 3, "duration_sec": 1200, "url": f"https://www.youtube.com/watch?v={video}"}
    key = api.post("/session", json=meta).json()["key"]
    api.post(f"/session/{key}/captions", json={"cues": said or [
        {"start": 120, "end": 126, "text": "Now circular wait means a closed chain."},
        {"start": 600, "end": 606, "text": "Banker's algorithm keeps the state safe."}]})
    if note:
        from sidecar import library
        path = library.lecture_note_path(vault, sessions.load_session(key).meta)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(note)
    shelf._checked.clear()
    return key


# --- finding -------------------------------------------------------------------------------

def test_a_word_finds_the_written_explanation_and_its_moment(client):
    api, vault = client
    key = _lecture(api, vault)
    hits = shelf.search(vault, "what is circular wait?")
    assert hits[0]["key"] == key and hits[0]["head"] == "The four conditions" and hits[0]["t"] == 120
    assert {h["kind"] for h in hits} >= {"note", "said"}
    assert shelf.search(vault, "deadlocks")[0]["key"] == key  # the plural finds the singular
    assert shelf.search(vault, "zebra") == []
    assert shelf.search(vault, "circ", typing=True) and not shelf.search(vault, "circ")


def test_hindi_words_are_whole_words(client):
    api, vault = client
    _lecture(api, vault, said=[{"start": 5, "end": 9, "text": "डेडलॉक तब होता है जब सब रुक जाएँ"}])
    assert "डेडलॉक" in shelf.search(vault, "डेडलॉक क्या है")[0]["body"]


def test_a_changed_note_is_read_again_and_a_deleted_lecture_leaves(client):
    api, vault = client
    key = _lecture(api, vault)
    assert not shelf.search(vault, "ostrich")
    path = vault / shelf.lectures(vault)[0]["note"]
    path.write_text(NOTE.replace("closed chain of processes", "ostrich chain of processes"))
    shelf._checked.clear()
    assert shelf.search(vault, "ostrich")
    import shutil
    shutil.rmtree(sessions.SESSIONS_ROOT / key)
    shelf._checked.clear()
    assert shelf.lectures(vault) == [] and shelf.topics(vault) == []


def test_search_survives_whatever_is_typed(client):
    api, vault = client
    _lecture(api, vault)
    for q in ['"', "circular\" OR *", "NEAR(", "a AND", "()", "-", "'; DROP TABLE pieces", "x" * 500]:
        assert api.get("/shelf/search", params={"q": q}).status_code == 200


# --- one video, one record ------------------------------------------------------------------

def test_a_video_opened_alone_and_from_a_playlist_is_one_lecture(client):
    api, _ = client
    alone = {"platform": "youtube", "lecture_id": "abc123", "lecture_title": "Deadlocks", "url": "https://www.youtube.com/watch?v=abc123"}
    first = api.post("/session", json=alone).json()["key"]
    again = api.post("/session", json={**alone, "course_id": "PL9", "course_title": "OS", "lecture_index": 4}).json()["key"]
    assert again == first
    assert [a["course_id"] for a in sessions.load_session(first).meta["also_in"]] == ["PL9"]
    other = api.post("/session", json={**alone, "lecture_id": "abc1234"}).json()["key"]
    assert other != first  # a longer id that starts the same is another video


# --- a terminal kept 378 pictures --------------------------------------------------------------

def _terminal(first: int, lines: int = 18, typed: str = "") -> str:
    img = Image.new("RGB", (1280, 720), "black")
    d = ImageDraw.Draw(img)
    rng = np.random.default_rng(7)
    words = ["".join(rng.choice(list("abcdefghijklmnop"), 7)) for _ in range(400)]
    for i in range(lines):
        n = first + i
        d.text((30, 12 + i * 38), "$ " + " ".join(words[n * 4 % 390:n * 4 % 390 + 4]), fill="white", font_size=26)
    if typed:
        d.text((30, 12 + lines * 38), "$ " + typed, fill="white", font_size=26)
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=88)
    return base64.b64encode(buf.getvalue()).decode()


def test_a_scrolling_terminal_keeps_a_few_screens_and_every_line(client):
    api, _ = client
    key = api.post("/session", json={"platform": "web", "lecture_id": "t", "lecture_title": "Shell", "url": "http://x/"}).json()["key"]
    for i in range(36):
        assert api.post(f"/session/{key}/frame", json={"t": 10 + i * 5, "data": _terminal(i)}).status_code == 200
    frames = sessions.load_session(key).frames
    assert len(frames) <= 14  # one line at a time, 36 screens
    kept = sorted(round((f["t"] - 10) / 5) for f in frames)
    seen = {line for first in kept for line in range(first, first + 18)}
    assert seen == set(range(36 + 17)), "a line was on a screen that was let go"
    on_disk = {p.name for p in (sessions.SESSIONS_ROOT / key / "frames").glob("*.jpg")}
    assert on_disk == {f["file"] for f in frames}


def test_slides_that_change_quickly_are_all_kept(client):
    api, _ = client
    key = api.post("/session", json={"platform": "web", "lecture_id": "s", "lecture_title": "Slides", "url": "http://x/"}).json()["key"]
    for i in range(10):
        api.post(f"/session/{key}/frame", json={"t": 10 + i * 6, "data": _terminal(i * 30)})
    assert len(sessions.load_session(key).frames) == 10


# --- remembering -----------------------------------------------------------------------------------

def test_memory_follows_fsrs():
    s, d = memory.after(None, memory.KNEW, 0)
    assert s == pytest.approx(3.173) and 1 <= d <= 10
    assert memory.recall(s, s) == pytest.approx(0.9)  # stability is the days until 90%
    later, _ = memory.after((s, d), memory.KNEW, 3)
    assert later > 2 * s
    lapsed, harder = memory.after((later, d), memory.FORGOT, 10)
    assert lapsed < s and harder > d


def test_cards_come_from_the_note_and_know_their_topic(client):
    api, vault = client
    key = _lecture(api, vault)
    cards = memory.cards(vault)
    by = {c["front"]: c for c in cards}
    assert by["Why does breaking circular wait prevent a deadlock?"]["topic_title"] == "The four conditions"
    assert by["Safe state"]["topic_title"] == "Banker's algorithm"
    assert by["Resource graph"]["kind"] == "explain"  # nothing asked about it, so: explain it
    assert all(c["key"] == key for c in cards)


def test_a_forgotten_card_comes_first_and_stays_faded_until_you_get_it(client):
    api, vault = client
    _lecture(api, vault)
    cards = api.post("/shelf/cards", json={}).json()["cards"]
    first = cards[0]
    res = api.post("/shelf/answer", json={"card": first["id"], "key": first["key"], "grade": 1})
    assert res.status_code == 200
    again = api.post("/shelf/cards", json={}).json()["cards"]
    assert again[0]["id"] == first["id"] and again[0]["chance"] <= 0.3
    api.post("/shelf/answer", json={"card": first["id"], "key": first["key"], "grade": 3})
    assert first["id"] not in [c["id"] for c in api.post("/shelf/cards", json={}).json()["cards"]]
    known = [t for t in api.get("/shelf").json()["topics"] if t["known"]]
    assert len(known) == 1 and known[0]["known"][0][2] == 3


def test_a_rewritten_note_keeps_what_you_answered(client):
    api, vault = client
    _lecture(api, vault)
    card = next(c for c in memory.cards(vault) if c["kind"] == "question")
    memory.record(card, memory.KNEW)
    path = vault / shelf.lectures(vault)[0]["note"]
    path.write_text(NOTE.replace("Why does breaking circular wait prevent a deadlock?", "Why does breaking the circular wait prevent any deadlock?"))
    shelf._checked.clear()
    now = next(c for c in memory.cards(vault) if c["kind"] == "question")
    assert now["id"] != card["id"] and memory.states(vault)[now["id"]]["n"] == 1


def test_a_half_written_line_costs_nothing(client):
    api, vault = client
    _lecture(api, vault)
    card = memory.cards(vault)[0]
    memory.record(card, memory.KNEW)
    with memory.log_path().open("a") as f:
        f.write('{"id": "x", "gra')
    memory.record(card, memory.KNEW)
    assert len(memory.answers()) == 2


# --- asking everything ---------------------------------------------------------------------------------

def _events(res):
    return [json.loads(line) for line in res.text.splitlines() if line]


def test_asking_cites_only_real_sources_and_hides_the_working(client, monkeypatch):
    api, vault = client
    _lecture(api, vault)
    seen = []

    def quick(prompt, pictures=None, on_text=None, accept=None, **kw):
        seen.append(prompt)
        raw = "COVERED: yes\nA closed chain of processes [1][9] — each waiting [2]."
        assert accept(raw)
        for piece in (raw[:6], raw[6:20], raw[20:]):
            on_text(piece)
        return raw, "fake"
    monkeypatch.setattr(llm, "quick", quick)
    res = api.post("/shelf/ask", json={"question": "what is circular wait?"}, headers={"X-Margin": "1"})
    events = _events(res)
    shown = "".join(e.get("text", "") for e in events)
    assert "COVERED" not in shown and shown.startswith("A closed chain")
    done = events[-1]["done"] if "done" in events[-1] else events[-1]
    assert "[9]" not in done["answer"] and "—" not in done["answer"]
    assert [s["n"] for s in done["sources"]] == [1, 2]
    assert done["sources"][0]["url"].endswith("t=120s") and done["sources"][0]["at"] == "02:00"
    assert "Answer in English" in seen[0]
    assert api.get("/shelf/asked").json()


def test_a_search_line_looks_again_and_is_never_shown(client, monkeypatch):
    api, vault = client
    _lecture(api, vault)
    replies = ["SEARCH: circular wait, resource graph", "COVERED: partly\nIt is the closed chain [1]."]
    told = []

    def quick(prompt, on_text=None, accept=None, **kw):
        raw = replies.pop(0)
        assert accept(raw)
        on_text(raw)
        return raw, "fake"
    monkeypatch.setattr(llm, "quick", quick)
    out = asking.ask(vault, "why do programs freeze together", on=told.append)
    assert out["answer"] == "It is the closed chain [1]." and out["covered"] == "partly"
    assert "SEARCH" not in "".join(e.get("text", "") for e in told) and {"again": True} in told


def test_an_index_in_code_is_not_a_source():
    text = "Take `arr[0]` and $x[7]$ [2], then [1, 9].\n```c\nint a[5]; a[3] = 1;\n```\nDone [4]."
    out = asking.clean(text, 2)
    assert out == "Take `arr[0]` and $x[7]$ [2], then [1].\n```c\nint a[5]; a[3] = 1;\n```\nDone."
    assert asking.cited(out) == [2, 1]


@pytest.mark.parametrize("question,want", [
    ("What is a deadlock?", "Answer in English"), ("deadlock kya hota hai", "Hinglish"), ("डेडलॉक क्या है", "Devanagari"),
    ("explain me the main ka-band radar", "Answer in English")])
def test_the_answer_is_in_the_language_of_the_question(question, want):
    assert want in asking.language(question)


def test_only_margin_may_ask_or_answer(client):
    api, _ = client
    from fastapi.testclient import TestClient
    from sidecar import main
    bare = TestClient(main.app)
    bare.headers.pop("x-margin", None)
    for path, body in (("/shelf/ask", {"question": "what is it"}), ("/shelf/cards", {}), ("/exams", {"name": "x", "lectures": ["y"]})):
        assert bare.post(path, json=body, headers={"Origin": "https://evil.example", "X-Margin": ""}).status_code == 403


# --- help while watching ----------------------------------------------------------------------------------

def test_explain_this_sends_what_was_just_said_and_the_slide(client, monkeypatch):
    api, vault = client
    key = _lecture(api, vault, said=[{"start": 10, "end": 14, "text": "Long before."}, {"start": 590, "end": 596, "text": "The safe state is this."},
                                     {"start": 700, "end": 706, "text": "Not said yet."}])
    api.post(f"/session/{key}/frame", json={"t": 580, "data": _terminal(3)})
    seen = {}

    def quick(prompt, pictures=None, **kw):
        seen.update(prompt=prompt, pictures=pictures)
        return "It is safe when everyone can finish — [09:50].", "fake"
    monkeypatch.setattr(llm, "quick", quick)
    res = api.post(f"/session/{key}/ask", json={"help": "explain", "at": 600}).json()
    assert "The safe state is this." in seen["prompt"]
    assert "Long before." not in seen["prompt"] and "Not said yet." not in seen["prompt"]
    assert len(seen["pictures"]) == 1
    assert "[09:50](https://www.youtube.com/watch?v=abc123" in res["answer"] and "—" not in res["answer"]
    assert api.post(f"/session/{key}/ask", json={"help": "missed", "at": 400}).status_code == 409  # nothing heard there
    assert api.post(f"/session/{key}/ask", json={"help": "missed"}).status_code == 422
    assert api.post(f"/session/{key}/ask", json={"help": "dance", "at": 4}).status_code == 422


def test_a_question_about_a_three_hour_lecture_finds_its_middle(client, monkeypatch):
    api, vault = client
    said = [{"start": i * 6, "end": i * 6 + 6, "text": f"filler sentence number {i} about nothing in particular at all"} for i in range(1800)]
    said[900]["text"] = "The zygomorphic trick is to subtract one."
    key = _lecture(api, vault, note=None, said=said)
    seen = {}
    monkeypatch.setattr(llm, "quick", lambda prompt, pictures=None, **kw: (seen.update(prompt=prompt) or "Subtract one.", "fake"))
    study.ask(sessions.load_session(key), None, "what is the zygomorphic trick?", vault=vault)
    assert "zygomorphic trick is to subtract one" in seen["prompt"]
