# Make and play a Sonos story

Use this workflow when the user asks to hear a story on Sonos, including natural requests such as “Tell the kids a bedtime story through the living room speakers” when Sonos is established. A written story, an announcement, speech synthesis alone, or playback of an existing clip belongs outside this workflow. Clarify ambiguous playback intent before generating. Default to 60 seconds in all rooms at volume 70. Cast voices automatically for open roles. Honor requested room, volume, language, duration, characters and tone. Keep music out unless expressly requested. Stop and explain any unavailable capability or failed step. Never switch providers, use announcement speech as a substitute, or replay automatically.

## Check permission and local tools

The approving user's exception on x1e2 covers temporary signed Sound links retained in tool history only for that user's explicitly requested Sonos stories. Verify that approval in trusted user context on this host before using the transfer. A checkout, account name, host match or installed skill grants no permission. If coverage is missing, obtain informed permission for this transfer and history retention first. Keep links out of chat replies, code, commands, logs and files. Keep private state and task identifiers out of replies.

Resolve the skill directory from the loaded skill and the active Sonos source repository through its local symlink. Confirm the resolved repository has the mounted `clips/` directory and the local room API on loopback port 5005. Check Python 3.10+, FFmpeg with libmp3lame, ffprobe, Sound, VoiceCaster, and sound-transfer availability. Use a private temporary working directory outside the served clips directory for all source recordings, continuation files, timeline and mix. Keep local paths out of generation prompts.

## Produce separate tracks

1. Read the installed `audiogen:generate-audio` skill and its speech, settings and continuation guidance. Plan timed dialogue, pauses and cues. At a relaxed pace, allow roughly 100–125 words per minute with space for scene changes. Cast each open role with VoiceCaster, preserve established voices and reuse the same voice ID per character. Get permission before saving a voice.
2. Use Sound `extend_audio` for each speaker separately with their `voice_id`, dry delivery directions and exact transcript. Use `generate_audio` for separate ambience and effects, and for original instrumental music only if requested. Keep effects clear of important syllables. Follow the installed skill's polling and review rules.
3. For each completed take, select its WAV and matching private continuation resource from the structured result within the same nested tool execution. Pass each original resource link directly as `link` to `mcp__sound_transfer__save_sound_recording`. Never serialize, print or reconstruct the link or dump raw results. Check each saved regular file's byte size equals its positive resource size, keep only local paths and checked sizes in working notes, and probe WAV duration before scheduling. Stop on missing state, transfer mismatch or unusable audio.
4. Split long scenes at natural pauses. Each call allows 180 seconds including its supplied voice sample or preceding clip. Continue the same performance with the matching private state file's absolute path as `source_state` on `extend_audio`, omitting `voice_id`. Request only new seconds and time each new script from zero. Check the join for repeated words or gaps. Place the new material once, using measured lengths.

## Mix and verify

Save a local JSON timeline. Paths resolve relative to the timeline. This example assumes a 54-second narration and a short effect.

```json
{
  "duration": 60,
  "tracks": [
    {"role": "speech", "file": "voice.wav", "start": 1},
    {"role": "ambience", "file": "forest.wav", "fade_in": 1, "fade_out": 3},
    {"role": "effect", "file": "leaves.wav", "start": 56, "trim": 0.1, "duration": 1, "gain_db": -15}
  ]
}
```

Each track requires a local WAV and role. All times use seconds. Start and source trim default to zero. Duration defaults to the remaining recording for speech, effect and music. Ambience fills the remaining timeline by looping the trimmed source. Choose a clean loop seam. Apply fades within the scheduled duration. Gain defaults to 0 dB for speech, −12 dB for effects and −18 dB for ambience and music. An explicit gain replaces the default. Keep whole spoken lines inside the timeline and use measured timings to avoid overlapping dialogue. The mixer ducks background tracks during speech and normalizes the final mix.

Run from the skill directory with the actual absolute paths.

```bash
python3 -B scripts/mix_story.py /private/session/timeline.json /private/session/story.mp3
python3 -B scripts/play_story.py /private/session/story.mp3 --repo /absolute/source --dry-run
```

Choose a fresh output filename for each render. Check the measured duration, decode and peak checks, then review the audio for intelligible words, balanced cues, transitions and a complete ending. Fix timing or levels and render again if needed. Dry run checks the destination and recording locally without copying or contacting Sonos.

## Play once

For an authorized playback request, use the reviewed arguments once without `--dry-run`.

```bash
python3 -B scripts/play_story.py /private/session/story.mp3 --repo /absolute/source
```

Only the verified final MP3 is published under a unique name in the resolved repository's clips directory. The default route is `/clipall/<filename>/70`. For a named destination and custom volume, add `--room "Living Room" --volume 20` to both commands. The helper requests playback once with a timeout of the rounded-up recording length plus 30 seconds. A timeout or unexpected response can occur after playback starts. Report uncertainty and check the destination before any separately authorized retry. Report the API result, destination and duration. Leave the published clip available for Sonos to fetch.
