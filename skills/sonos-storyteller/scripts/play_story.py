"""Publish one verified story to the local Sonos clips mount and request playback once."""

import argparse
import json
import math
import shutil
import subprocess
import tempfile
import uuid
from http.client import HTTPConnection, HTTPException
from pathlib import Path
from urllib.parse import quote

from mix_story import verify


def play(story: Path, repo: Path, room: str | None = None, volume: int = 70,
         dry_run: bool = False) -> None:
    if room is not None and (
        not room.strip() or room in {".", ".."} or not room.isprintable()
        or any(char in room for char in "/\\?#%")
    ):
        raise ValueError("invalid room")
    if type(volume) is not int or not 0 <= volume <= 100:
        raise ValueError("invalid volume")
    root = repo.resolve(strict=True)
    clips = root / "clips"
    if clips.is_symlink() or not clips.is_dir() or not (root / "mcp/lib/sonos-api-client.js").is_file():
        raise ValueError("expected the local Sonos repository and clips directory")
    duration = verify(story)
    timeout = math.ceil(duration) + 30
    name = f"story-{uuid.uuid4().hex}.mp3"
    destination = "clipall" if room is None else f"{quote(room, safe='')}/clip"
    route = f"/{destination}/{name}/{volume}"
    if dry_run:
        print(f"Dry run {route} timeout={timeout}s")
        return

    with tempfile.NamedTemporaryFile(dir=clips) as temp:
        with story.open("rb") as source:
            shutil.copyfileobj(source, temp)
        temp.flush()
        candidate = Path(temp.name)
        if verify(candidate) != duration:
            raise ValueError("copy duration changed")
        candidate.chmod(0o644)
        (clips / name).hardlink_to(candidate)

    print(f"Published {name}", flush=True)
    connection = HTTPConnection("127.0.0.1", 5005, timeout=timeout)
    try:
        connection.request("GET", route)
        response = connection.getresponse()
        body = json.loads(response.read(65536))
        if not 200 <= response.status < 300 or not isinstance(body, dict) or body.get("status") != "success":
            raise ValueError("Sonos did not confirm playback")
    except (HTTPException, OSError, ValueError) as error:
        raise RuntimeError("Playback unconfirmed. Check the room before another request.") from error
    finally:
        connection.close()
    print("Sonos API reported success")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("story", type=Path)
    parser.add_argument("--repo", required=True, type=Path)
    parser.add_argument("--room", help="Named room (defaults to all rooms)")
    parser.add_argument("--volume", default=70, type=int)
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    try:
        play(**vars(args))
    except RuntimeError as error:
        parser.exit(1, f"{error}\n")
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        parser.exit(1, f"Story preparation failed ({type(error).__name__}).\n")
