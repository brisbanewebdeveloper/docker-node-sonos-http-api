"""Offline integration tests using synthetic tones and a mocked HTTP boundary."""

import json
import math
import subprocess
import sys
import tempfile
import unittest
import wave
from array import array
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from mix_story import mix, run, verify
from play_story import play


class StoryTests(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.plan = self.root / "plan.json"
        self.output = self.root / "story.mp3"
        self.voice = {"file": "voice.wav", "role": "speech", "start": 0.5}
        for name, frequency, samples in [("voice", 440, 8000), ("bed", 800, 1600)]:
            with wave.open(str(self.root / f"{name}.wav"), "wb") as wav:
                wav.setparams((1, 2, 8000, 0, "NONE", ""))
                wav.writeframes(array("h", (
                    round(12000 * math.sin(2 * math.pi * frequency * i / 8000))
                    for i in range(samples)
                )).tobytes())

    def render(self, *tracks: dict) -> float:
        self.plan.write_text(json.dumps({"duration": 2, "tracks": tracks}))
        return mix(self.plan, self.output)

    def test_loop_ducks_during_speech_and_recovers(self) -> None:
        duration = self.render(self.voice, {"role": "ambience", "file": "bed.wav",
                                            "fade_in": 0.05, "fade_out": 0.05})
        self.assertAlmostEqual(duration, 2, delta=0.1)

        def level(start: float) -> float:
            report = run("ffmpeg", "-nostdin", "-ss", str(start), "-t", "0.15",
                         "-i", str(self.output), "-af", "highpass=f=700:p=2,highpass=f=700:p=2,"
                         "highpass=f=700:p=2,highpass=f=700:p=2,volumedetect", "-f", "null", "-")
            return float(report.split("mean_volume: ")[1].split()[0])

        self.assertGreater(level(0.2), level(0.9) + 3)
        self.assertGreater(level(1.8), level(0.9) + 3)

    def test_speech_trim_gain_and_effect(self) -> None:
        self.render(dict(self.voice, trim=0.3, duration=0.6, gain_db=-1),
                    {"file": "bed.wav", "role": "effect", "start": 1.5})
        self.assertAlmostEqual(verify(self.output), 2, delta=0.1)

    def test_invalid_plans_never_publish(self) -> None:
        for changes in [{"start": 1.5}, {"duration": 1.2}, {"trim": 1},
                        {"role": "ambience"}, {"fade_in": 2}, {"start": math.nan},
                        {"gain_db": True}, {"file": "missing.wav"}, {"typo": 2}]:
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.render(dict(self.voice, **changes))
            self.assertFalse(self.output.exists())

    @patch("play_story.HTTPConnection")
    def test_room_and_timeout(self, connection) -> None:
        self.render(self.voice)
        clips = self.root / "clips"
        clips.mkdir()
        marker = self.root / "mcp/lib/sonos-api-client.js"
        marker.parent.mkdir(parents=True)
        marker.touch()
        repo = self.root / "alias"
        repo.symlink_to(self.root, target_is_directory=True)
        dry_run = subprocess.run(
            [sys.executable, "-B", str(Path(__file__).resolve().parents[1] / "scripts/play_story.py"),
             str(self.output), "--repo", str(repo), "--dry-run"],
            check=True, capture_output=True, text=True,
        )
        self.assertRegex(dry_run.stdout, r"^Dry run /clipall/story-[a-f0-9]+\.mp3/70 timeout=")
        connection.assert_not_called()
        self.assertEqual(list(clips.iterdir()), [])
        for room, volume in [("../all", 20), ("", 0), ("Office", 101)]:
            with self.assertRaises(ValueError):
                play(self.output, repo, room, volume)
        response = connection.return_value.getresponse.return_value
        response.status = 200
        response.read.return_value = b'{"status":"success"}'
        play(self.output, repo)
        expected_timeout = math.ceil(verify(self.output)) + 30
        connection.assert_called_once_with("127.0.0.1", 5005, timeout=expected_timeout)
        published, = clips.iterdir()
        self.assertEqual(published.read_bytes(), self.output.read_bytes())
        request = connection.return_value.request
        request.assert_called_once_with("GET", f"/clipall/{published.name}/70")
        request.reset_mock()
        request.side_effect = TimeoutError()
        with self.assertRaisesRegex(RuntimeError, "unconfirmed"):
            play(self.output, repo, "Kid's Den", 0)
        request.assert_called_once()
        self.assertRegex(request.call_args.args[1], r"^/Kid%27s%20Den/clip/story-[a-f0-9]+\.mp3/0$")


if __name__ == "__main__":
    unittest.main()
