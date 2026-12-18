"""A fake LLM server speaking just enough of the Anthropic and OpenAI APIs.

Every answer carries a hit counter, so a replayed answer is easy to tell from
a fresh one, and the server can count how many real calls a test made.
"""

from __future__ import annotations

import gzip
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

pytest_plugins = ["pytester"]

SECRET_KEY = "sk-test-SECRET-do-not-record"


def _anthropic_message(body: dict, n: int) -> dict:
    last = body["messages"][-1]
    content = last["content"]
    if isinstance(content, list) and any(b.get("type") == "tool_result" for b in content):
        blocks = [{"type": "text", "text": f"Refund done (call #{n})"}]
        stop = "end_turn"
    elif body.get("tools") and "refund" in str(content).lower():
        blocks = [{"type": "tool_use", "id": f"toolu_{n}", "name": "issue_refund", "input": {"order_id": "123"}}]
        stop = "tool_use"
    else:
        blocks = [{"type": "text", "text": f"answer #{n}"}]
        stop = "end_turn"
    return {
        "id": f"msg_{n}", "type": "message", "role": "assistant", "model": body["model"],
        "content": blocks, "stop_reason": stop, "stop_sequence": None,
        "usage": {"input_tokens": 10, "output_tokens": 5},
    }


def _anthropic_stream(body: dict, n: int) -> bytes:
    events = [
        ("message_start", {"type": "message_start", "message": {
            "id": f"msg_{n}", "type": "message", "role": "assistant", "model": body["model"], "content": [],
            "stop_reason": None, "stop_sequence": None, "usage": {"input_tokens": 10, "output_tokens": 0}}}),
        ("content_block_start", {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}}),
        ("content_block_delta", {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "streamed "}}),
        ("content_block_delta", {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": f"#{n}"}}),
        ("content_block_stop", {"type": "content_block_stop", "index": 0}),
        ("message_delta", {"type": "message_delta", "delta": {"stop_reason": "end_turn", "stop_sequence": None}, "usage": {"output_tokens": 2}}),
        ("message_stop", {"type": "message_stop"}),
    ]
    return "".join(f"event: {e}\ndata: {json.dumps(d)}\n\n" for e, d in events).encode()


def _openai_completion(body: dict, n: int) -> dict:
    return {
        "id": f"chatcmpl-{n}", "object": "chat.completion", "created": 1700000000, "model": body["model"],
        "choices": [{"index": 0, "message": {"role": "assistant", "content": f"openai answer #{n}"}, "finish_reason": "stop"}],
        "usage": {"prompt_tokens": 3, "completion_tokens": 3, "total_tokens": 6},
    }


class FakeLLMServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self):
        super().__init__(("127.0.0.1", 0), _Handler)
        self.hits = 0
        self.lock = threading.Lock()

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.server_address[1]}"


class _Handler(BaseHTTPRequestHandler):
    server: FakeLLMServer

    def log_message(self, *args):  # keep test output clean
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        with self.server.lock:
            self.server.hits += 1
            n = self.server.hits
        if self.path == "/v1/messages" and body.get("stream"):
            self._send(_anthropic_stream(body, n), "text/event-stream")
        elif self.path == "/v1/messages":
            self._send(json.dumps(_anthropic_message(body, n)).encode(), "application/json", gzip_ok=True)
        elif self.path == "/v1/chat/completions":
            self._send(json.dumps(_openai_completion(body, n)).encode(), "application/json", gzip_ok=True)
        else:
            self.send_error(404)

    def _send(self, payload: bytes, content_type: str, gzip_ok: bool = False):
        self.send_response(200)
        self.send_header("content-type", content_type)
        self.send_header("request-id", "req_fake")
        self.send_header("set-cookie", "session=secret-cookie")
        if gzip_ok and "gzip" in self.headers.get("accept-encoding", ""):
            payload = gzip.compress(payload)
            self.send_header("content-encoding", "gzip")
        self.send_header("content-length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


@pytest.fixture(scope="session")
def _server():
    server = FakeLLMServer()
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield server
    server.shutdown()


@pytest.fixture
def llm_server(_server):
    _server.hits = 0
    return _server


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch):
    monkeypatch.delenv("CI", raising=False)
    monkeypatch.delenv("CASSETTEKIT_RECORD_MODE", raising=False)
