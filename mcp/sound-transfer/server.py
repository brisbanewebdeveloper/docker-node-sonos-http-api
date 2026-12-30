"""Local, pipe-only MCP bridge to the installed Sound download helper."""

import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit
import wave


HELPER = Path.home() / (
    ".codex/plugins/cache/openai-curated-remote/audiogen/1.0.25/"
    "skills/generate-audio/scripts/save_track.py"
)
OUTPUT = Path.home() / ".sound-recordings"
TIMEOUT = 120
MAX_BYTES = 116_000_000
FORMATS = {
    "audio/wav": ("wav", MAX_BYTES),
    "application/octet-stream": ("(?:dat|latents)", 10 * 1024 * 1024),
}
TOOL = {
    "name": "save-sound-recording",
    "description": (
        "Save one Sound WAV or its private continuation file (.dat or .latents). "
        "Pass the original resource_link "
        "as link via nested tool calls only. Never paste or print signed URLs."
    ),
    "inputSchema": {
        "type": "object",
        "properties": {
            "link": {
                "type": "object",
                "required": ["type", "uri", "name", "mimeType", "size", "_meta"],
                "properties": {
                    "type": {"type": "string", "const": "resource_link"},
                    "uri": {"type": "string"},
                    "name": {"type": "string"},
                    "mimeType": {"type": "string", "enum": list(FORMATS)},
                    "size": {"type": "integer", "minimum": 1, "maximum": MAX_BYTES},
                    "_meta": {
                        "type": "object",
                        "required": ["openai/downloadUrl"],
                        "properties": {"openai/downloadUrl": {"type": "string"}},
                    },
                },
            }
        },
        "required": ["link"],
        "additionalProperties": False,
    },
}


def validate(link: dict) -> None:
    """Match the installed helper's allowed filename, MIME and size combinations."""
    if not isinstance(link, dict) or link["type"] != "resource_link":
        raise ValueError
    suffix, limit = FORMATS[link["mimeType"]]
    if type(link["size"]) is not int or not 0 < link["size"] <= limit:
        raise ValueError
    if not re.fullmatch(rf"(?:sound|music)-[0-9]{{1,3}}(?:\.[0-9]{{1,2}})?s-[0-9a-f]{{12}}\.{suffix}", link["name"]):
        raise ValueError
    if not re.fullmatch(r"sediment://[^\s]+", link["uri"]):
        raise ValueError
    url = link["_meta"]["openai/downloadUrl"]
    if not isinstance(url, str) or not url.startswith("https://") or re.search(r"[\s\\#\x00-\x1f\x7f]", url):
        raise ValueError
    parsed = urlsplit(url)
    if not re.fullmatch(r"sdmnt[a-z0-9]+\.oaiusercontent\.com", parsed.netloc) or not parsed.path.strip("/"):
        raise ValueError


def check_wav(path: Path, size: int) -> None:
    with path.open("rb") as stream:
        header = stream.read(12)
        if header[:4] != b"RIFF" or header[8:] != b"WAVE" or int.from_bytes(header[4:8], "little") != size - 8:
            raise ValueError
        stream.seek(0)
        with wave.open(stream, "rb") as audio:
            width = audio.getnchannels() * audio.getsampwidth()
            remaining = audio.getnframes() * width
            if not 0 < remaining <= size:
                raise ValueError
            while remaining:
                chunk = audio.readframes(8192)
                if not chunk or len(chunk) % width:
                    raise ValueError
                remaining -= len(chunk)
            if audio.readframes(1):
                raise ValueError


def save(link: dict) -> Path:
    """Publish a verified recording atomically without replacing an existing name."""
    validate(link)
    raw = json.dumps(link, allow_nan=False).encode()
    if len(raw) >= 65536:
        raise ValueError
    OUTPUT.mkdir(mode=0o700, exist_ok=True)
    info = OUTPUT.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError
    destination = OUTPUT / link["name"]
    if destination.exists() or destination.is_symlink():
        raise FileExistsError
    with tempfile.TemporaryDirectory(dir=OUTPUT) as directory:
        subprocess.run(
            [sys.executable, "-I", str(HELPER)], cwd=directory, input=raw,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=TIMEOUT, check=True,
        )
        candidate = Path(directory) / link["name"]
        info = candidate.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_size != link["size"]:
            raise ValueError
        if link["mimeType"] == "audio/wav":
            check_wav(candidate, link["size"])
        candidate.chmod(0o600)
        os.link(candidate, destination)
    return destination


def dispatch(method: str, params: dict) -> dict:
    if method == "initialize":
        version = params.get("protocolVersion")
        if version not in ("2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"):
            version = "2025-11-25"
        return {
            "protocolVersion": version, "capabilities": {"tools": {}},
            "serverInfo": {"name": "sound-transfer", "version": "1.0.0"},
        }
    if method == "ping":
        return {}
    if method == "tools/list":
        return {"tools": [TOOL]}
    if method != "tools/call":
        raise LookupError
    args = params.get("arguments")
    if params.get("name") != TOOL["name"] or not isinstance(args, dict) or set(args) != {"link"}:
        raise ValueError
    try:
        path = save(args["link"])
        return {"content": [{"type": "text", "text": str(path)}]}
    except (OSError, ValueError, TypeError, LookupError, subprocess.SubprocessError, wave.Error, EOFError):
        return {"isError": True, "content": [{"type": "text", "text": "Sound recording could not be saved."}]}


def respond(line: bytes) -> dict | None:
    reply = {"jsonrpc": "2.0", "id": None}
    try:
        message = json.loads(line)
    except (ValueError, RecursionError):
        return {**reply, "error": {"code": -32700, "message": "Parse error"}}
    if not isinstance(message, dict) or message.get("jsonrpc") != "2.0" or not isinstance(message.get("method"), str):
        return {**reply, "error": {"code": -32600, "message": "Invalid request"}}
    if "id" not in message:
        return None
    if type(message["id"]) not in (str, int):
        return {**reply, "error": {"code": -32600, "message": "Invalid request"}}
    reply["id"] = message["id"]
    try:
        params = message.get("params", {})
        if not isinstance(params, dict):
            raise ValueError
        reply["result"] = dispatch(message["method"], params)
    except LookupError:
        reply["error"] = {"code": -32601, "message": "Method not found"}
    except ValueError:
        reply["error"] = {"code": -32602, "message": "Invalid parameters"}
    except Exception:
        # Never let unexpected library diagnostics disclose request data.
        reply["error"] = {"code": -32603, "message": "Internal error"}
    return reply


def main() -> None:
    """Read bounded newline-delimited JSON-RPC messages from a pipe."""
    if sys.stdin.isatty():
        raise SystemExit("Nonterminal stdin required")
    stream = sys.stdin.buffer
    while line := stream.readline(131072):
        if not line.endswith(b"\n"):
            while line and not line.endswith(b"\n"):
                line = stream.readline(131072)
            line = b""
        reply = respond(line)
        if reply is not None:
            print(json.dumps(reply), flush=True)


if __name__ == "__main__":
    main()
