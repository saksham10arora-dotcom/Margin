"""Routes for Margin's library page: everything you watched, at once.

  GET    /shelf                    every lecture and topic, with what you remember of it
  GET    /shelf/search?q=          the moments that match, as you type
  POST   /shelf/ask                an answer from all of it (a line of JSON per event, as it is written)
  GET    /shelf/asked              what you asked before (DELETE: forget one, or all)
  POST   /shelf/cards              what to be asked next
  POST   /shelf/answer             how well you knew one
  GET    /exams, POST /exams       your exams; a new one, with its papers
  GET    /exams/{id}               one, as it is being prepared (DELETE: forget it)
  POST   /exams/{id}/start         prepare it, or carry on (with more papers, if given)
  POST   /exams/{id}/practice      a paper to sit
  POST   /exams/{id}/sit           your answers, marked
"""
from __future__ import annotations

import base64
import binascii
import json
import logging
import queue
import re
import threading
import time
from datetime import date
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from sidecar import asking, exams, library, llm, memory, papers, sessions, shelf
from sidecar.config import get_vault_path

logger = logging.getLogger("margin.shelf")

MOST_ASKED = 200
MOST_FILES = 12
MOST_FILE_BYTES = 40_000_000


def _only_margin(request: Request) -> None:
    """A web page can send a request to localhost but not this header, so no
    site you visit can spend your models or touch your exams."""
    if request.method != "GET" and request.headers.get("x-margin") != "1":
        raise HTTPException(status_code=403, detail="Only Margin's own pages can do this")


router = APIRouter(dependencies=[Depends(_only_margin)])


# --- the shelf ----------------------------------------------------------------------------------------

def _public(lecture: dict, vault: Path) -> dict:
    note = vault / lecture["note"] if lecture.get("note") else None
    return {"obsidian": library.obsidian_uri(note) if note else None} | {k: lecture.get(k) for k in ("key", "title", "course", "course_id", "section", "place", "platform", "url", "author",
                                        "duration", "watched", "slides", "note", "gist", "last")}


@router.get("/shelf")
def get_shelf(vault_path: Path = Depends(get_vault_path)):
    rows = shelf.lectures(vault_path)
    known: dict[str, list] = {}
    for state in memory.states(vault_path).values():
        if state["topic"]:
            known.setdefault(state["topic"], []).append([state["s"], round(state["last"]), state["grade"]])
    count: dict[str, int] = {}
    for card in memory.cards(vault_path):
        if card["topic"]:
            count[card["topic"]] = count.get(card["topic"], 0) + 1
    return {
        "lectures": sorted((_public(r, vault_path) for r in rows), key=lambda r: -(r["last"] or 0)),
        # `known`: [how long it lasts in days, when you last answered, how it went] for each of its cards you were asked
        "topics": [{"id": t["id"], "key": t["key"], "title": t["title"], "t": t["t"], "known": known.get(t["id"], []), "cards": count.get(t["id"], 0)}
                   for t in shelf.topics(vault_path)],
        "exams": [_brief(e) for e in exams.every()],
        "vault": vault_path.name,
    }


@router.get("/shelf/search")
def search(q: str, vault_path: Path = Depends(get_vault_path)):
    """Matches by lecture, the best three moments of each."""
    groups: dict[str, dict] = {}
    for n, hit in enumerate(shelf.search(vault_path, q[:300], limit=60, typing=True), 1):
        row = groups.setdefault(hit["key"], {"lecture": _public(hit["lecture"], vault_path), "moments": []})
        if len(row["moments"]) < 3:
            row["moments"].append(asking.source(n, hit, q))
    return {"q": q, "results": list(groups.values())[:12]}


# --- asking --------------------------------------------------------------------------------------------

class Turn(BaseModel):
    question: str
    answer: str = ""


class AskAll(BaseModel):
    question: str
    keys: list[str] | None = None
    before: list[Turn] = []


_asked_lock = threading.Lock()


def _asked_path() -> Path:
    return sessions.SESSIONS_ROOT.parent / "asked.json"


def _asked() -> list[dict]:
    try:
        return json.loads(_asked_path().read_text())
    except (OSError, ValueError):
        return []


def _write_asked(entries: list[dict]) -> None:
    path = _asked_path()
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(entries[-MOST_ASKED:], ensure_ascii=False))
    tmp.replace(path)


@router.post("/shelf/ask")
def ask(body: AskAll, vault_path: Path = Depends(get_vault_path)):
    question = body.question.strip()
    if not 2 <= len(question) <= 1500:
        raise HTTPException(status_code=422, detail="Ask a question of up to 1500 characters")
    events: queue.Queue = queue.Queue()

    def work():
        try:
            result = asking.ask(vault_path, question, body.keys or None, [t.model_dump() for t in body.before], on=events.put)
            entry = {**result, "id": f"a{int(time.time() * 1000):x}", "at": time.time(), "keys": body.keys or None}
            with _asked_lock:
                _write_asked([*_asked(), entry])
            events.put({"done": entry})
        except llm.EngineError as e:
            logger.warning("Could not answer: %s", e)
            events.put({"error": "Every model is busy right now. Try again in a minute." if isinstance(e, llm.Busy) else str(e)[:400]})
        except Exception as e:  # noqa: BLE001 -- the page is waiting: tell it
            logger.exception("Asking failed")
            events.put({"error": f"Margin could not answer that: {e}"[:300]})
        finally:
            events.put(None)

    threading.Thread(target=work, daemon=True).start()

    def lines():
        while (event := events.get()) is not None:
            yield json.dumps(event, ensure_ascii=False) + "\n"
    return StreamingResponse(lines(), media_type="application/x-ndjson")


@router.get("/shelf/asked")
def asked():
    return {"asked": list(reversed(_asked()))}


@router.delete("/shelf/asked")
def forget_asked(id: str | None = None):
    with _asked_lock:
        _write_asked([e for e in _asked() if id and e["id"] != id])
    return {"ok": True}


# --- memory --------------------------------------------------------------------------------------------

class CardsRequest(BaseModel):
    keys: list[str] | None = None
    topic: str | None = None
    by: float | None = None  # the exam: what will be gone by then comes first
    limit: int = Field(12, ge=1, le=60)


@router.post("/shelf/cards")
def next_cards(body: CardsRequest, vault_path: Path = Depends(get_vault_path)):
    rows = {r["key"]: r for r in shelf.lectures(vault_path)}
    out = []
    for card in memory.due(vault_path, body.keys, body.topic, body.by, body.limit):
        lecture = rows.get(card["key"], {})
        hit = {"lecture": lecture, "key": card["key"], "t": card["t"], "t_end": None, "slide": None, "kind": "note",
               "head": card["topic_title"] or "", "body": "", "topic": card["topic"]}
        out.append({**card, "source": asking.source(1, hit), "folder": str(Path(lecture["note"]).parent) if lecture.get("note") else ""})
    return {"cards": out}


class CardAnswer(BaseModel):
    card: str
    key: str
    grade: int = Field(ge=1, le=3)


@router.post("/shelf/answer")
def answer_card(body: CardAnswer, vault_path: Path = Depends(get_vault_path)):
    card = memory.find(vault_path, body.card, body.key)
    if card is None:
        raise HTTPException(status_code=404, detail="That question is no longer in the note")
    memory.record(card, body.grade)
    state = memory.states(vault_path).get(card["id"])
    return {"ok": True, "topic": card["topic"], "lasts": state and state["s"]}


# --- exams ---------------------------------------------------------------------------------------------

class File(BaseModel):
    name: str
    data: str  # base64, or a data URL


class NewExam(BaseModel):
    name: str
    keys: list[str]
    date: str | None = None
    files: list[File] = []


def _bytes(data: str, what: str) -> bytes:
    try:
        raw = base64.b64decode(data.split(",", 1)[1] if data.startswith("data:") else data)
    except (ValueError, IndexError, binascii.Error):
        raise HTTPException(status_code=400, detail=f"{what} could not be read")
    if len(raw) > MOST_FILE_BYTES:
        raise HTTPException(status_code=413, detail=f"{what} is over 40 MB")
    return raw


def _keep(exam: dict, files: list[File]) -> None:
    """Papers are opened as they arrive, so a locked PDF is said now and not five minutes in."""
    if len(exam["papers"]) + len(files) > MOST_FILES:
        raise HTTPException(status_code=422, detail=f"Up to {MOST_FILES} files for one exam")
    ready = []
    for f in files:
        raw = _bytes(f.data, f.name)
        try:
            paper = papers.read(f.name, raw)
        except papers.Unreadable as e:
            raise HTTPException(status_code=422, detail=str(e))
        ready.append((f.name[:120], raw, paper))
    store = exams.folder() / exam["id"]
    store.mkdir(parents=True, exist_ok=True)
    for name, raw, paper in ready:
        file = f"p{len(exam['papers']) + 1}{re.sub(r'[^.a-z0-9]', '', Path(name).suffix.lower())[:6]}"
        (store / file).write_bytes(raw)
        exam["papers"].append({"name": name, "file": file, "pages": paper.pages, "left_out": paper.left_out, "found": None})


def _brief(exam: dict) -> dict:
    last = exam["attempts"][-1] if exam["attempts"] else None
    return {"id": exam["id"], "name": exam["name"], "date": exam["date"], "state": exam["state"], "message": exam["message"], "done": exam["done"],
            "total": exam["total"], "questions": len(exam["questions"]), "papers": len(exam["papers"]), "keys": exam["keys"],
            "last": last and {"marks": last["marks"], "of": last["of"], "at": last["at"]}}


def _exam_or_404(exam_id: str) -> dict:
    exam = exams.load(exam_id)
    if exam is None:
        raise HTTPException(status_code=404, detail="No such exam")
    return exam


def _whole(exam: dict, vault_path: Path) -> dict:
    note = vault_path / exam["note"] if exam.get("note") else None
    return {**exam, "papers": [{k: v for k, v in p.items() if k != "found"} | {"questions": len(p["found"]) if p.get("found") is not None else None} for p in exam["papers"]],
            "topics": exams.topics(exam) if all("topic" in q for q in exam["questions"]) else [],
            "obsidian_uri": library.obsidian_uri(note) if note and note.exists() else None}


@router.get("/exams")
def list_exams():
    return {"exams": [_brief(e) for e in exams.every()]}


@router.post("/exams")
def new_exam(body: NewExam, vault_path: Path = Depends(get_vault_path)):
    name = re.sub(r"\s+", " ", body.name).strip()[:100]
    here = {r["key"] for r in shelf.lectures(vault_path)}
    keys = [k for k in dict.fromkeys(body.keys) if k in here]
    if not name:
        raise HTTPException(status_code=422, detail="Give the exam a name")
    if not keys:
        raise HTTPException(status_code=422, detail="Choose the lectures it covers")
    if body.date:
        try:
            date.fromisoformat(body.date)
        except ValueError:
            raise HTTPException(status_code=422, detail="That date could not be read")
    exam = exams.create(name, keys, body.date or None)
    try:
        _keep(exam, body.files)
    except HTTPException:
        exams.remove(exam["id"])
        raise
    exams.save(exam)
    exams.start(vault_path, exam["id"])
    return _whole(exams.load(exam["id"]), vault_path)


@router.get("/exams/{exam_id}")
def get_exam(exam_id: str, vault_path: Path = Depends(get_vault_path)):
    return _whole(_exam_or_404(exam_id), vault_path)


@router.delete("/exams/{exam_id}")
def delete_exam(exam_id: str):
    exam = _exam_or_404(exam_id)
    if exam["state"] == "working":
        raise HTTPException(status_code=409, detail="It is still being prepared")
    exams.remove(exam_id)
    return {"ok": True}


@router.post("/exams/{exam_id}/start")
def start_exam(exam_id: str, vault_path: Path = Depends(get_vault_path)):
    _exam_or_404(exam_id)
    exams.start(vault_path, exam_id)
    return _whole(_exam_or_404(exam_id), vault_path)


class PracticeRequest(BaseModel):
    count: int = Field(5, ge=1, le=30)


@router.post("/exams/{exam_id}/practice")
def practice(exam_id: str, body: PracticeRequest):
    exam = _exam_or_404(exam_id)
    if not exam["questions"] or any("topic" not in q for q in exam["questions"]):
        raise HTTPException(status_code=409, detail="It is still being prepared")
    return {"questions": exams.set_paper(exam, body.count)}


class Written(BaseModel):
    q: str
    text: str = ""
    photos: list[str] = []


class Sat(BaseModel):
    answers: list[Written]


@router.post("/exams/{exam_id}/sit")
def sit(exam_id: str, body: Sat, vault_path: Path = Depends(get_vault_path)):
    exam = _exam_or_404(exam_id)
    known = {q["id"] for q in exam["questions"]}
    answers = []
    for a in body.answers[:30]:
        if a.q not in known:
            raise HTTPException(status_code=422, detail="A question of another exam")
        try:
            answers.append((a.q, a.text, [papers.picture(_bytes(p, "A photo")) for p in a.photos[:6]]))
        except papers.Unreadable as e:
            raise HTTPException(status_code=422, detail=str(e))
    if not any(text.strip() or pics for _, text, pics in answers):
        raise HTTPException(status_code=422, detail="Nothing is written yet")
    try:
        return exams.sit(vault_path, exam_id, answers)
    except llm.EngineError as e:
        raise HTTPException(status_code=502, detail="Every model is busy right now. Your answers are still on the page: try again in a minute." if isinstance(e, llm.Busy) else str(e)[:300])
