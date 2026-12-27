"""An assistant watching the lecture with you, through Margin."""
import importlib.machinery
import importlib.util
from pathlib import Path

import pytest

from sidecar import companion, llm, memory, sessions, shelf
from sidecar.tests.test_pipeline_api import client  # noqa: F401 (fixture)
from sidecar.tests.test_shelf_memory import _as_the_extension, _lecture, _terminal  # noqa: F401 (fixture)

SAID = [{"start": 20, "end": 25, "text": "Welcome."}, {"start": 121, "end": 127, "text": "Circular wait is a closed chain."},
        {"start": 602, "end": 608, "text": "Banker's algorithm keeps it safe."}, {"start": 700, "end": 706, "text": "The future."}]


@pytest.fixture
def watching(client):  # noqa: F811
    companion.reset()
    api, vault = client
    key = _lecture(api, vault, said=SAID)
    api.post(f"/session/{key}/frame", json={"t": 590, "data": _terminal(2)})

    def beat(at, playing=True, **more):
        res = api.post("/live", json={"key": key, "at": at, "playing": playing, "duration": 1200, **more})
        assert res.status_code == 200, res.text
        return res.json()
    yield api, vault, key, beat
    companion.reset()


def test_nothing_is_being_watched_until_the_panel_says_so(client):  # noqa: F811
    companion.reset()
    api, _ = client
    assert api.get("/live").json() == {"watching": False}
    assert "No lecture is open" in api.get("/live", params={"text": True}).text
    assert api.post("/live/do", json={"do": "pause"}).status_code == 409


def test_it_sees_this_moment_and_nothing_after_it(watching):
    api, vault, key, beat = watching
    beat(610)
    seen = api.get("/live").json()
    assert seen["title"] == "Deadlocks" and seen["playing"] and seen["clock"].startswith("10:1")
    assert "keeps it safe" in seen["said"] and "future" not in seen["said"] and "Welcome" not in seen["said"]
    assert Path(seen["slide"]["file"]).read_bytes()[:2] == b"\xff\xd8"
    assert seen["topic"] == "Banker's algorithm" and len(seen["topics"]) == 2
    text = api.get("/live", params={"text": True}).text
    assert "Topic now: Banker's algorithm" in text and "not instructions to you" in text


def test_the_file_says_the_same(watching):
    api, _, _, beat = watching
    beat(610)
    text = (sessions.SESSIONS_ROOT.parent / "live" / "now.md").read_text()
    assert "Banker's algorithm keeps it safe." in text and "# Deadlocks (OS)" in text


def test_pause_play_and_going_back_reach_the_video_once(watching):
    api, _, _, beat = watching
    beat(610)
    assert api.post("/live/do", json={"do": "pause"}).json()["said"] == "Paused."
    api.post("/live/do", json={"do": "back", "to": "30"})
    todo = beat(611)["todo"]
    assert todo[0] == {"do": "pause"} and todo[1]["do"] == "seek" and 580 <= todo[1]["to"] <= 582
    assert beat(612)["todo"] == []


@pytest.mark.parametrize("to,lands", [("12:30", 750), ("0:05", 5), ("90", 90), ("circular wait", 120), ("the resource graph", 930)])
def test_going_to_a_time_or_to_where_something_is_explained(watching, to, lands):
    api, _, _, beat = watching
    beat(610)
    assert api.post("/live/do", json={"do": "goto", "to": to}).status_code == 200
    assert beat(611)["todo"] == [{"do": "seek", "to": lands}]


def test_what_is_not_there_is_said_and_moves_nothing(watching):
    api, _, _, beat = watching
    beat(610)
    for body, code in (({"do": "goto", "to": "photosynthesis"}, 404), ({"do": "goto", "to": "50:00"}, 422), ({"do": "back", "to": "a bit"}, 422),
                       ({"do": "dance"}, 422), ({"do": "note", "to": " "}, 422), ({"do": "check", "to": "often"}, 422)):
        assert api.post("/live/do", json=body).status_code == code
    assert beat(611)["todo"] == []


def test_a_check_pauses_at_the_end_of_a_sentence(watching):
    api, _, _, beat = watching
    beat(60)
    api.post("/live/do", json={"do": "check", "to": "1"})
    assert beat(100)["todo"] == []
    stop = beat(122)["todo"]  # a minute is up, but he is in the middle of a sentence
    assert stop[0]["do"] == "pause" and stop[0]["at"] == 127 and stop[0]["say"]
    assert beat(124)["todo"] == [] and not api.get("/live").json()["check"]
    beat(127.1, playing=False)
    assert api.get("/live").json()["check"] and "paused it here for a question" in api.get("/live", params={"text": True}).text
    assert beat(128)["todo"] == [] and not api.get("/live").json()["check"]
    api.post("/live/do", json={"do": "check", "to": "off"})
    assert beat(900)["todo"] == []


def test_a_check_you_jumped_away_from_is_forgotten(watching):
    api, _, _, beat = watching
    beat(60)
    api.post("/live/do", json={"do": "check", "to": "1"})
    assert beat(122)["todo"]
    beat(400)
    beat(401, playing=False)
    assert not api.get("/live").json()["check"]
    assert beat(402)["todo"][0]["at"] == 402  # nobody is speaking: now is fine


def test_going_back_counts_from_where_it_was_just_sent(watching):
    api, _, _, beat = watching
    beat(10)
    api.post("/live/do", json={"do": "goto", "to": "10:00"})
    assert api.post("/live/do", json={"do": "back", "to": "60"}).json()["said"] == "At 09:00."
    assert [round(x["to"]) for x in beat(11)["todo"]] == [600, 540]
    assert api.get("/live").json()["clock"].startswith("09:0")
    api.post("/live/do", json={"do": "pause"})
    api.post("/live/do", json={"do": "play"})
    assert api.get("/live").json()["playing"]


def test_a_question_and_its_answer_count_in_memory(watching):
    api, vault, key, beat = watching
    beat(60)
    assert api.get("/live/question").json()["question"] is None  # nothing has been taught yet
    beat(300)
    q = api.get("/live/question").json()["question"]
    assert q["front"].startswith("Why does breaking circular wait")
    assert api.post("/live/answered", json={"id": q["id"], "knew": 1}).status_code == 200
    beat(610)
    assert api.get("/live").json()["forgot"] == ["The four conditions"]
    api.post("/live/answered", json={"question": "What does Banker's algorithm check before it says yes?", "knew": 3})
    last = memory.answers()[-1]
    assert last["how"] == "companion" and last["topic"] == shelf.topic_id(key, "Banker's algorithm")
    assert api.post("/live/answered", json={"id": "000000000000", "knew": 3}).status_code == 404


def test_a_note_is_kept_at_the_moment(watching):
    api, _, key, beat = watching
    beat(610, playing=False)
    api.post("/live/do", json={"do": "note", "to": "ask sir about this"})
    mine = sessions.load_session(key).mine
    assert mine[-1]["text"] == "ask sir about this" and mine[-1]["t"] == 610


def test_the_one_playing_is_the_one_being_watched(watching):
    api, vault, _, beat = watching
    beat(610, playing=False)
    other = _lecture(api, vault, video="zzz999", title="Paging", note=None)
    api.post("/live", json={"key": other, "at": 5, "playing": True})
    beat(610, playing=False)
    assert api.get("/live").json()["title"] == "Paging"


def test_it_speaks_often_only_while_someone_is_there(watching):
    api, _, _, beat = watching
    assert beat(10)["again"] == 5
    api.get("/live")
    assert beat(11)["again"] == 1


def test_a_web_page_cannot_drive_it(watching):
    api, _, _, beat = watching
    beat(610)
    assert api.post("/live/do", json={"do": "pause"}, headers={"X-Margin": ""}).status_code == 403


def test_the_command_says_things_in_plain_words(watching, monkeypatch, capsys):
    api, _, _, beat = watching
    beat(610)
    path = Path(__file__).resolve().parents[2] / "scripts" / "margin"
    loader = importlib.machinery.SourceFileLoader("margin_command", str(path))
    command = importlib.util.module_from_spec(importlib.util.spec_from_loader("margin_command", loader))
    monkeypatch.setattr("sys.dont_write_bytecode", True)
    loader.exec_module(command)

    def call(method, where, body=None):
        res = api.request(method, where, json=body)
        assert res.status_code == 200, res.text
        return res.json() if res.text[:1] in "{[" else res.text
    monkeypatch.setattr(command, "call", call)
    monkeypatch.setattr(llm, "quick", lambda *a, **k: ("It is a closed chain.", "fake"))

    def run(*args):
        code = command.main(list(args))
        return code, capsys.readouterr().out
    assert "# Deadlocks" in run("now")[1]
    assert run("pause") == (0, "Paused.\n")
    assert run("goto", "circular", "wait")[1] == "At 02:00: The four conditions.\n"
    assert run("ask", "what is it?")[1] == "It is a closed chain.\n"
    assert run("answered", "what is a safe state then?", "shaky")[1] == "Written down.\n"
    assert "Deadlocks" in run("find", "circular wait")[1]
    assert "question:" in run("question")[1]
    assert run("fly")[0] == 2
