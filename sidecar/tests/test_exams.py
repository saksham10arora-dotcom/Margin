"""Past papers in, what to study and its answers out, and a practice paper marked."""
import base64
import io
import json
import random
import re
import shutil
import sys
import time

import pytest
from PIL import Image

from sidecar import exams, llm, memory, papers
from sidecar.tests.test_pipeline_api import client  # noqa: F401 (fixture)
from sidecar.tests.test_shelf_memory import _as_the_extension, _lecture  # noqa: F401 (fixture)

PAPER = "End Term Dec 2023\n1(a) Define circular wait. (2)\n1(b) Solve Banker's algorithm for the data. (10)\n2 What is thrashing? (3)\n" + "x " * 200
READ = """<<<Q>>>
paper: End Term Dec 2023
no: 1(a)
marks: 2
text: Define circular wait.
<<<Q>>>
paper: End Term Dec 2023
no: 1(b)
marks: 10
text: Solve Banker's algorithm.
| P | A |
|---|---|
| 1 | 2 |
<<<Q>>>
paper: -
no: 2
marks: 3
text: What is thrashing?
"""


class Model:
    """Answers each kind of prompt the way a model does."""

    def __init__(self):
        self.prompts = []
        self.fail = 0

    def quick(self, prompt, pictures=None, accept=None, **kw):
        self.prompts.append((prompt, pictures))
        if "Copy out every question" in prompt:
            raw = READ if pictures or "Dec 2023" in prompt else READ.replace("2023", "2022")
        elif "asks the same thing" in prompt:
            n = len(re.findall(r"^\d+\. ", prompt.split("<<<QUESTIONS")[1], re.MULTILINE))
            topics = ["Deadlock conditions", "Banker's algorithm", "Memory management"]
            raw = "\n".join(f"{i} | {topics[(i - 1) % 3]} | {i - 3 if i > 3 and i % 3 == 1 else 0}" for i in range(1, n + 1))
        else:
            raw = "marks: 1.5/2\nright: The definition.\nmissing:\n- An example.\nfix: Learn an example."
        assert accept is None or accept(raw), raw
        return raw, "fake"

    def generate(self, prompt, pictures=None, accept=None, **kw):
        self.prompts.append((prompt, pictures))
        if self.fail:
            self.fail -= 1
            raise llm.EngineError("Every model is busy")
        if "setting a university exam" in prompt:
            return "\n".join(f"<<<Q>>>\npaper: -\nno: {i}\nmarks: 5\ntext: Likely question {i}?" for i in range(1, 9)), "fake"
        asked = re.findall(r"^(\d+)\. .*?$", prompt.split("<<<QUESTIONS")[1], re.MULTILINE)
        out = []
        for n in asked:
            line = re.search(rf"^{n}\. .*$", prompt.split("<<<QUESTIONS")[1], re.MULTILINE).group(0)
            taught = "thrashing" not in line
            out.append(f"<<<A {n}>>>\ncovered: {'yes' if taught else 'no'}\nanswer:\n{'It is a closed chain [1]. Again [1].' if taught else 'Too much paging [1].'}")
        raw = "\n".join(out)
        assert accept is None or accept(raw), raw
        return raw, "fake"


@pytest.fixture
def model(monkeypatch):
    m = Model()
    monkeypatch.setattr(llm, "quick", m.quick)
    monkeypatch.setattr(llm, "generate", m.generate)
    return m


def _data(text: str) -> str:
    return base64.b64encode(text.encode()).decode()


def _finished(api, exam_id, timeout=20):
    deadline = time.time() + timeout
    while time.time() < deadline:
        exam = api.get(f"/exams/{exam_id}").json()
        if exam["state"] in ("done", "stopped"):
            return exam
        time.sleep(0.05)
    raise AssertionError("never finished")


def _new(api, key, **more):
    body = {"name": "OS end term", "keys": [key], "date": "2027-01-08",
            "files": [{"name": "dec23.txt", "data": _data(PAPER)}, {"name": "dec22.txt", "data": _data(PAPER.replace("2023", "2022"))}], **more}
    return api.post("/exams", json=body)


def test_papers_become_topics_answers_and_a_note(client, model):
    api, vault = client
    key = _lecture(api, vault)
    exam = _finished(api, _new(api, key).json()["id"])
    assert exam["state"] == "done", exam["message"]
    assert [q["text"].splitlines()[0] for q in exam["questions"][:3]] == ["Define circular wait.", "Solve Banker's algorithm.", "What is thrashing?"]
    assert exam["questions"][3]["same_as"] == "q1"  # asked both years
    top = {t["topic"]: t for t in exam["topics"]}
    assert exam["topics"][0]["topic"] == "Banker's algorithm" and top["Deadlock conditions"]["times"] == 2
    assert top["Memory management"]["covered"] == "no" and top["Deadlock conditions"]["covered"] == "yes"
    assert exam["questions"][2]["answer"] == "Too much paging." and exam["questions"][2]["sources"] == []
    first = exam["questions"][0]
    assert first["sources"][0]["key"] == key and first["sources"][0]["url"]
    note = (vault / exam["note"]).read_text()
    assert exam["note"] == "Exams/OS end term.md" and "| Banker's algorithm | 2x | 20 |" in note
    assert "None of these lectures teach this." in note and "—" not in note
    answer = note[note.index("Define circular wait."):].split("\n\n")[0]
    assert answer.count("](https://") == 1  # the moment once, not after every line
    assert api.get("/exams").json()["exams"][0]["questions"] == 6


def test_a_stop_half_way_keeps_what_is_done_and_carries_on(client, model):
    api, vault = client
    key = _lecture(api, vault)
    model.fail = 1
    exam = _finished(api, _new(api, key).json()["id"])
    assert exam["state"] == "stopped" and exam["questions"]
    before = len([p for p, _ in model.prompts if "Copy out every question" in p])
    api.post(f"/exams/{exam['id']}/start")
    time.sleep(0.1)
    exam = _finished(api, exam["id"])
    assert exam["state"] == "done"
    assert len([p for p, _ in model.prompts if "Copy out every question" in p]) == before  # the papers are not read twice


def test_a_restart_in_the_middle_says_so(client, model):
    api, vault = client
    exam = exams.create("X", [_lecture(api, vault)], None)
    exam["state"] = "working"
    exams.save(exam)
    assert "restarted" in api.get(f"/exams/{exam['id']}").json()["message"]


def test_no_paper_means_likely_questions(client, model):
    api, vault = client
    exam = _finished(api, _new(api, _lecture(api, vault), files=[]).json()["id"])
    assert exam["state"] == "done" and len(exam["questions"]) == 8
    assert "No past paper was given" in (vault / exam["note"]).read_text()


def test_a_note_that_is_already_there_is_never_written_over(client, model):
    api, vault = client
    key = _lecture(api, vault)
    (vault / "Exams").mkdir()
    (vault / "Exams/OS end term.md").write_text("mine")
    exam = _finished(api, _new(api, key).json()["id"])
    assert (vault / "Exams/OS end term.md").read_text() == "mine" and exam["note"] == "Exams/OS end term 2.md"


def test_a_practice_paper_is_marked_and_counts(client, model):
    api, vault = client
    exam = _finished(api, _new(api, _lecture(api, vault)).json()["id"])
    ids = api.post(f"/exams/{exam['id']}/practice", json={"count": 3}).json()["questions"]
    ids = [q["id"] if isinstance(q, dict) else q for q in ids]
    assert len(set(ids)) == 3
    res = api.post(f"/exams/{exam['id']}/sit", json={"answers": [{"q": "q1", "text": "A closed chain."}, {"q": "q2", "text": " "}]})
    sat = res.json()
    assert [(a["q"], a["marks"], a["of"]) for a in sat["answers"]] == [("q1", 1.5, 2), ("q2", 0, 10)]
    assert sat["marks"] == 1.5 and sat["of"] == 12
    assert {a["how"] for a in memory.answers()} == {"exam"}
    assert api.get("/exams").json()["exams"][0]["last"]["marks"] == 1.5
    for bad in ([{"q": "nope", "text": "x"}], [{"q": "q1", "text": " "}]):
        assert api.post(f"/exams/{exam['id']}/sit", json={"answers": bad}).status_code == 422


def test_marks_never_go_over_what_the_question_carries(client, monkeypatch):
    monkeypatch.setattr(llm, "quick", lambda *a, **k: ("**Marks:** 9/2\n**Right:** all\n**Missing:** -\n**Fix:** -", "fake"))
    out = exams.grade(None, {}, {"id": "q1", "marks": 2.0, "text": "?", "topic": "T"}, "answer", [])
    assert out["marks"] == 2 and out["missing"] == "" and out["right"] == "all"


def test_a_practice_paper_spreads_over_topics():
    exam = {"attempts": [], "questions": [{"id": f"q{i}", "topic": f"T{i % 4}", "marks": 5, "text": "?"} for i in range(16)]}
    for seed in range(20):
        picked = exams.set_paper(exam, 4, random.Random(seed))
        assert len({int(q[1:]) % 4 for q in picked}) == 4


def test_bad_requests_are_told_what_is_wrong(client, model):
    api, vault = client
    key = _lecture(api, vault)
    assert _new(api, key, name=" ").status_code == 422
    assert _new(api, "nope").status_code == 422
    assert _new(api, key, date="soon").status_code == 422
    broken = _new(api, key, files=[{"name": "x.png", "data": base64.b64encode(b"\x89PNG\x00\xff\xfe").decode()}])
    assert broken.status_code == 422 and "could not be opened" in broken.json()["detail"]
    assert api.get("/exams").json()["exams"] == []  # nothing half made is left behind
    for bad in ("../../etc", "e1", "e" + "z" * 9):
        assert api.get(f"/exams/{bad}").status_code == 404


# --- opening a paper ---------------------------------------------------------------------------

def _text_pdf(lines: list[str]) -> bytes:
    body = "BT /F1 12 Tf 60 760 Td 16 TL " + " ".join(f"({line}) Tj T*" for line in lines) + " ET"
    objs = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
            f"<< /Length {len(body)} >>\nstream\n{body}\nendstream", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]
    out, at = "%PDF-1.4\n", []
    for i, o in enumerate(objs, 1):
        at.append(len(out))
        out += f"{i} 0 obj\n{o}\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n" + "".join(f"{a:010d} 00000 n \n" for a in at)
    return (out + f"trailer << /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF").encode()


needs_pdf = pytest.mark.skipif(sys.platform != "darwin" and not shutil.which("pdftoppm"), reason="no PDF reader here")


@needs_pdf
def test_a_typed_pdf_is_read_as_text_and_a_scan_as_pictures():
    typed = papers.read("a.pdf", _text_pdf([f"Question {i}: explain topic number {i} in detail with an example" for i in range(8)]))
    assert "Question 3" in typed.text and not typed.pictures
    scan = io.BytesIO()
    Image.new("RGB", (900, 1200), "white").save(scan, "PDF", save_all=True, append_images=[Image.new("RGB", (900, 1200), "grey")])
    paper = papers.read("b.pdf", scan.getvalue())
    assert not paper.text and len(paper.pictures) == 2 and paper.pages == 2


@needs_pdf
def test_a_broken_pdf_says_so():
    with pytest.raises(papers.Unreadable, match="could not be opened"):
        papers.read("c.pdf", b"%PDF-1.4 nonsense")


def test_a_sideways_photo_is_turned_upright():
    img = Image.new("RGB", (2400, 1200), "white")
    exif = img.getexif()
    exif[274] = 6  # the camera was held on its side
    buf = io.BytesIO()
    img.save(buf, "JPEG", exif=exif)
    w, h = Image.open(io.BytesIO(papers.picture(buf.getvalue()))).size
    assert h > w and max(w, h) <= papers.LONG_EDGE


# --- an answer someone is waiting for ----------------------------------------------------------------

class Stream:
    def __init__(self, status=200, pieces=(), finish="STOP", wait=0.0):
        self.status_code, self.pieces, self.finish, self.wait = status, pieces, finish, wait

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def read(self):
        return b""

    def iter_lines(self):
        time.sleep(self.wait)
        for i, p in enumerate(self.pieces):
            last = {"finishReason": self.finish} if i == len(self.pieces) - 1 else {}
            yield "data: " + json.dumps({"candidates": [{"content": {"parts": [{"text": p}]}, **last}]})


@pytest.fixture
def fast(monkeypatch):
    monkeypatch.setattr(llm, "load_api_keys", lambda name: ["k-one", "k-two"] if name == "GEMINI_API_KEY" else [])
    monkeypatch.setattr(llm, "_gemini_first", lambda: True)
    monkeypatch.setattr(llm, "QUICK_MODELS", [("slow", "low"), ("quick", "low")])
    monkeypatch.setattr(llm, "QUICK_HEAD_START", 0.15)
    monkeypatch.setattr(llm, "generate", lambda *a, **k: ("the long way", "chain"))
    answers = {}
    asked = []

    def stream(method, url, headers=None, json=None, timeout=None):  # noqa: A002
        assert "k-" not in url and headers["x-goog-api-key"].startswith("k-")
        model = re.search(r"/models/([\w.-]+):|/([\w.-]+):stream", url)
        name = next(g for g in model.groups() if g)
        asked.append(name)
        return answers[name].pop(0) if isinstance(answers[name], list) else answers[name]
    monkeypatch.setattr(llm.httpx, "stream", stream)
    return answers, asked


def test_the_first_to_speak_answers(fast):
    answers, _ = fast
    answers.update(slow=Stream(pieces=["late"], wait=1.0), quick=Stream(pieces=["Hel", "lo"]))
    heard = []
    began = time.time()
    assert llm.quick("q", on_text=heard.append) == ("Hello", "quick")
    assert heard == ["Hel", "lo"] and time.time() - began < 0.9


def test_a_key_that_is_used_up_hands_over_to_the_next(fast):
    answers, asked = fast
    answers.update(slow=[Stream(429), Stream(pieces=["ok"])], quick=Stream(500))
    assert llm.quick("q")[0] == "ok" and asked[:2] == ["slow", "slow"]


def test_an_answer_cut_off_is_taken_back_and_written_again(fast):
    answers, _ = fast
    answers.update(slow=Stream(pieces=["half of"], finish="MAX_TOKENS"), quick=Stream(pieces=["whole"]))
    heard = []
    assert llm.quick("q", on_text=heard.append)[0] == "whole"
    assert heard == ["half of", None, "whole"]


def test_when_the_quick_ones_fail_the_usual_order_answers(fast):
    answers, _ = fast
    answers.update(slow=Stream(503), quick=Stream(503))
    heard = []
    assert llm.quick("q", on_text=heard.append) == ("the long way", "chain") and heard == ["the long way"]


def test_another_model_first_in_your_order_is_the_one_that_answers(fast, monkeypatch):
    monkeypatch.setattr(llm, "_gemini_first", lambda: False)
    assert llm.quick("q")[1] == "chain" and fast[1] == []
