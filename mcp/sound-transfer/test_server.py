"""Offline protocol tests using an isolated helper and synthetic PCM."""

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import server


LINK = {
    "type": "resource_link", "uri": "sediment://fixture",
    "name": "sound-1s-012345abcdef.wav", "size": 16044, "mimeType": "audio/wav",
    "_meta": {"openai/downloadUrl": "https://sdmnt1.oaiusercontent.com/test?sig=PRIVATE"},
}
STATE = LINK | {
    "name": LINK["name"].replace(".wav", ".dat"), "size": 7, "mimeType": "application/octet-stream",
}
FIXTURE = """
import json, sys, time, wave
from pathlib import Path

assert sys.flags.isolated and not sys.stdin.isatty() and len(sys.argv) == 1
link = json.load(sys.stdin)
assert 'PRIVATE' in link['_meta']['openai/downloadUrl']
print(link, file=sys.stderr)
print(link)
path = Path(link['name'])
if link['mimeType'] == 'application/octet-stream':
    if link['uri'] == 'sediment://symlink':
        path.symlink_to(__file__)
    else:
        path.write_bytes(b'fixture')
    sys.exit(0)
with wave.open(str(path), 'wb') as audio:
    audio.setparams((1, 2, 8000, 0, 'NONE', ''))
    audio.writeframes(bytes(16000))
if link['uri'] == 'sediment://timeout':
    time.sleep(10)
if link['uri'] == 'sediment://error':
    sys.exit(1)
if link['uri'] == 'sediment://bad':
    path.write_bytes(bytes(16044))
if link['uri'] == 'sediment://short':
    data = path.read_bytes()[:-2]
    path.write_bytes(data[:4] + (len(data)-8).to_bytes(4, 'little') + data[8:])
"""


def call(link: dict, **extra: object) -> dict:
    return {"method": "tools/call", "params": {
        "name": server.TOOL["name"], "arguments": {"link": link, **extra},
    }}


class TransferTests(unittest.TestCase):
    def test_production_handshake_and_discovery(self) -> None:
        messages = [
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
                "protocolVersion": "2025-11-25", "capabilities": {},
                "clientInfo": {"name": "offline", "version": "1"},
            }},
            {"jsonrpc": "2.0", "method": "notifications/initialized"},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
        ]
        result = subprocess.run(
            [sys.executable, "-I", str(Path(server.__file__).resolve())],
            input="".join(json.dumps(item) + "\n" for item in messages),
            text=True, capture_output=True, check=True, timeout=5,
        )
        assert not result.stderr
        init, listing = map(json.loads, result.stdout.splitlines())
        assert init["id"] == 1 and init["result"]["capabilities"] == {"tools": {}}
        assert listing["id"] == 2 and listing["result"]["tools"] == [server.TOOL]

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.output = self.root / "private"
        self.helper = self.root / "fixture.py"
        self.helper.write_text(FIXTURE)

    def exchange(self, *requests: dict) -> list[dict]:
        # Override paths only inside the test process. Production takes no options.
        bootstrap = """
import server
from pathlib import Path
server.HELPER = Path('fixture.py').absolute()
server.OUTPUT = Path('private').absolute()
server.TIMEOUT = 1
server.main()
"""
        lines = []
        expected = []
        for i, item in enumerate(requests):
            message = {"jsonrpc": "2.0", **item}
            if not item["method"].startswith("notifications/"):
                message["id"] = i
                expected.append(i)
            lines.append(json.dumps(message))
        result = subprocess.run(
            [sys.executable, "-IB", "-c", "import sys; sys.path.insert(0, sys.argv[1])\n" + bootstrap,
             str(Path(__file__).resolve().parent)],
            cwd=self.root, input="\n".join(lines) + "\n", text=True, capture_output=True, timeout=6,
        )
        assert "PRIVATE" not in result.stdout + result.stderr
        assert result.returncode == 0 and not result.stderr
        replies = [json.loads(line) for line in result.stdout.splitlines()]
        assert [item["id"] for item in replies] == expected
        return replies

    def test_lifecycle_and_exclusive_save(self) -> None:
        init, tools, saved, duplicate, ping = self.exchange(
            {"method": "initialize", "params": {"protocolVersion": "2025-06-18"}},
            {"method": "notifications/initialized"},
            {"method": "tools/list"}, call(LINK), call(LINK), {"method": "ping"},
        )
        assert init["result"]["protocolVersion"] == "2025-06-18"
        assert tools["result"]["tools"] == [server.TOOL]
        path = self.output / LINK["name"]
        assert saved["result"]["content"][0]["text"] == str(path)
        assert path.stat().st_size == LINK["size"]
        assert path.stat().st_mode & 0o777 == 0o600
        assert self.output.stat().st_mode & 0o777 == 0o700
        assert duplicate["result"]["isError"] and ping["result"] == {}

    def test_bad_inputs_never_reach_helper(self) -> None:
        urls = ["http://sdmnt1.oaiusercontent.com/test", "https://sdmnt1.oaiusercontent.com.evil/test",
                "https://user@sdmnt1.oaiusercontent.com/test", "https://[", "https://localhost/test",
                "https://sdmnt1.oaiusercontent.com:443/test", "https://sdmnt1.oaiusercontent.com/\n"]
        changes = [{"_meta": {"openai/downloadUrl": url}} for url in urls]
        changes += [{"size": size} for size in (True, 0, -1, server.MAX_BYTES + 1)]
        changes += [{"name": "../" + LINK["name"]}, {"name": "/tmp/example.wav"},
                    {"mimeType": "application/octet-stream"}, {"type": "text"}, {"uri": "file:///tmp"},
                    {"_meta": {}}, {"description": "x" * 66000}]
        replies = self.exchange(*(call(LINK | change) for change in changes), call(LINK, path="/tmp"))
        assert all(reply["result"]["isError"] for reply in replies[:-1])
        assert replies[-1]["error"]["code"] == -32602
        assert not self.output.exists()

    def test_private_continuations(self) -> None:
        latents = STATE | {"name": STATE["name"].replace(".dat", ".latents")}
        for link in (STATE, latents):
            path = self.output / link["name"]
            saved, duplicate = self.exchange(call(link), call(link))
            assert saved["result"]["content"][0]["text"] == str(path)
            assert path.read_bytes() == b"fixture" and path.stat().st_mode & 0o777 == 0o600
            assert duplicate["result"]["isError"]

    def test_continuation_limits_and_integrity(self) -> None:
        for size in (0, 10 * 1024 * 1024 + 1):
            assert self.exchange(call(STATE | {"size": size}))[0]["result"]["isError"]
        assert not self.output.exists()
        server.validate(STATE | {"size": 10 * 1024 * 1024})
        replies = self.exchange(call(STATE | {"size": 8}), call(STATE | {"uri": "sediment://symlink"}),
                                call(STATE | {"mimeType": "audio/wav"}))
        assert all(reply["result"]["isError"] for reply in replies)
        assert not list(self.output.iterdir())

    def test_incomplete_invalid_and_timed_out_downloads_are_removed(self) -> None:
        replies = self.exchange(
            call(LINK | {"size": 16045}), call(LINK | {"size": 16042, "uri": "sediment://short"}),
            *(call(LINK | {"uri": "sediment://" + mode}) for mode in ("bad", "error", "timeout")),
            {"method": "ping"},
        )
        assert all(reply["result"]["isError"] for reply in replies[:-1])
        assert replies[-1]["result"] == {}
        assert not list(self.output.iterdir())

    def test_refuse_symlink_and_public_directory(self) -> None:
        self.output.symlink_to(self.root)
        assert self.exchange(call(LINK))[0]["result"]["isError"]
        self.output.unlink()
        self.output.mkdir()
        self.output.chmod(0o755)
        assert self.exchange(call(LINK))[0]["result"]["isError"]


if __name__ == "__main__":
    unittest.main()
