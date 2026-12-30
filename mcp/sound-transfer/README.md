# Sound transfer

Run this local stdio server as the user who owns the Sound installation. Set the MCP command to `python3` with arguments `-I` and the absolute path to `server.py`. It requires Python 3.10+ and the installed Audiogen 1.0.25 helper at `~/.codex/plugins/cache/openai-curated-remote/audiogen/1.0.25/skills/generate-audio/scripts/save_track.py`. Review the helper path when updating the plugin.

Call `save-sound-recording` only from a nested tool call. Pass `{link: resource_link}` using one original completed Sound object per call. Save the WAV and its matching private continuation file separately. Keep the signed object out of chat, logs, terminal input, command arguments and files. The host may record tool arguments. Use only a trusted local host that supports private nested calls.

Success returns the absolute path under `~/.sound-recordings/` (directory mode 0700, files 0600). Keep this directory outside web roots and shared mounts. WAVs (`audio/wav`) must be valid PCM and at most 116,000,000 bytes. Private `.dat` and `.latents` files (`application/octet-stream`) must be nonempty and at most 10 MiB. The tool verifies exact sizes, rejects existing names and gives the helper 120 seconds. After a failure, check the installed helper, directory permissions and existing filename without printing the link.

Run the offline tests from the repository root with `python3 -B -m unittest discover -s mcp/sound-transfer -v`. They use a temporary helper and synthetic PCM.
