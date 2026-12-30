"""Render a local story timeline with FFmpeg."""

import argparse
import json
import math
import re
import subprocess
import tempfile
from pathlib import Path

DEFAULT_GAIN = {"speech": 0, "ambience": -18, "effect": -12, "music": -18}


def run(*args: str) -> str:
    result = subprocess.run(args, capture_output=True, text=True, timeout=300)
    if result.returncode:
        raise ValueError(f"{args[0]} failed while processing local audio")
    return result.stdout + result.stderr


def number(value: object, minimum: float = 0) -> float:
    if type(value) not in (float, int) or not math.isfinite(value) or value < minimum:
        raise ValueError("invalid timeline number")
    return float(value)


def probe(path: Path, codec: str) -> float:
    if not path.is_file() or not path.stat().st_size:
        raise ValueError("missing or empty recording")
    data = json.loads(run("ffprobe", "-v", "error", "-protocol_whitelist", "file",
                          "-f", codec, "-show_entries", "format=duration:stream=codec_type",
                          "-of", "json", str(path.resolve())))
    if [s["codec_type"] for s in data["streams"]] != ["audio"]:
        raise ValueError("expected one audio stream")
    return number(float(data["format"].get("duration", 0)), 0.001)


def verify(path: Path) -> float:
    duration = probe(path, "mp3")
    report = run("ffmpeg", "-nostdin", "-xerror", "-f", "mp3", "-i", str(path.resolve()),
                 "-af", "volumedetect", "-f", "null", "-")
    peak = re.search(r"max_volume: ([-.\d]+) dB", report)
    if not peak or not -60 < float(peak[1]) < 0:
        raise ValueError("silent, too quiet or clipping output")
    return duration


def track_filter(track: dict, directory: Path, total: float) -> tuple[Path, str]:
    if not isinstance(track, dict) or track.keys() - {
        "role", "file", "start", "trim", "duration", "gain_db", "fade_in", "fade_out"
    }:
        raise ValueError("invalid track fields")
    role = track.get("role")
    name = track.get("file")
    if role not in DEFAULT_GAIN or not isinstance(name, str) or "://" in name:
        raise ValueError("expected a known role and local WAV")
    path = (directory / name).resolve()
    available = probe(path, "wav") - number(track.get("trim", 0))
    start = number(track.get("start", 0))
    loop = role == "ambience"
    length = number(track.get("duration", total - start if loop else available), 0.001)
    fade_in = number(track.get("fade_in", 0))
    fade_out = number(track.get("fade_out", 0))
    gain = number(track.get("gain_db", DEFAULT_GAIN[role]), -90)
    if available <= 0 or start + length > total + 1e-6 or fade_in + fade_out > length or gain > 12:
        raise ValueError("track exceeds timeline, fade or gain limits")
    if not loop and length > available + 1e-6:
        raise ValueError("track exceeds recording duration")
    filters = [f"atrim=start={track.get('trim', 0)}", "asetpts=PTS-STARTPTS",
               "aresample=44100", "aformat=sample_fmts=fltp:channel_layouts=stereo"]
    if loop and length > available:
        filters.append(f"aloop=loop=-1:size={max(1, round(available * 44100))}")
    filters.append(f"atrim=duration={length}")
    if fade_in:
        filters.append(f"afade=t=in:d={fade_in}")
    if fade_out:
        filters.append(f"afade=t=out:st={length - fade_out}:d={fade_out}")
    filters.extend([f"volume={gain}dB", f"adelay={round(start * 44100)}S:all=1",
                    f"apad=whole_dur={total}"])
    return path, ",".join(filters)


def mix(timeline: Path, output: Path) -> float:
    plan = json.loads(timeline.read_text(encoding="utf-8"))
    if not isinstance(plan, dict) or plan.keys() - {"duration", "tracks"}:
        raise ValueError("invalid timeline fields")
    total = number(plan.get("duration", 60), 0.1)
    tracks = plan.get("tracks")
    if not isinstance(tracks, list) or output.suffix != ".mp3" or output.exists():
        raise ValueError("expected tracks and a new MP3 destination")
    inputs = []
    graph = []
    speech = []
    background = []
    for index, track in enumerate(tracks):
        path, chain = track_filter(track, timeline.parent, total)
        inputs.extend(["-f", "wav", "-i", str(path)])
        label = f"[t{index}]"
        graph.append(f"[{index}:a]{chain}{label}")
        (speech if track["role"] == "speech" else background).append(label)
    if not speech:
        raise ValueError("story needs speech")
    graph.append("".join(speech) + f"amix=inputs={len(speech)}:normalize=0,volumedetect[voice]")
    source = "[voice]"
    if background:
        graph.extend([
            "".join(background) + f"amix=inputs={len(background)}:normalize=0[bed]",
            "[voice]asplit[main][key]",
            "[bed][key]sidechaincompress=threshold=0.025:ratio=8:attack=8:release=300[quiet]",
            "[main][quiet]amix=inputs=2:normalize=0[combined]",
        ])
        source = "[combined]"
    graph.append(source + f"atrim=duration={total},loudnorm=I=-18:TP=-2:LRA=9[out]")
    with tempfile.TemporaryDirectory(dir=output.parent) as folder:
        temp = Path(folder) / "mix.mp3"
        report = run("ffmpeg", "-nostdin", "-nostats", "-xerror", *inputs,
            "-filter_complex", ";".join(graph), "-map", "[out]", "-ar", "44100",
            "-ac", "2", "-c:a", "libmp3lame", "-b:a", "192k", str(temp))
        voice_peak = re.search(r"max_volume: ([-.\d]+) dB", report)
        if not voice_peak or not -60 < float(voice_peak[1]) < 0:
            raise ValueError("silent or clipping narration")
        duration = verify(temp)
        if abs(duration - total) > 0.1:
            raise ValueError("incorrect mix duration")
        output.hardlink_to(temp)
    return duration


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("timeline", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    try:
        print(f"Verified {mix(args.timeline, args.output):.2f} seconds")
    except (ValueError, OSError, TypeError, OverflowError, subprocess.SubprocessError) as error:
        parser.exit(1, f"Mix failed ({type(error).__name__}). Check local inputs and timing.\n")
