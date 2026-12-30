# docker-node-sonos-http-api
Docker wrapper for https://github.com/jishi/node-sonos-http-api

[![GitHub issues](https://img.shields.io/github/issues/chrisns/docker-node-sonos-http-api.svg)](https://github.com/chrisns/docker-node-sonos-http-api/issues)
[![GitHub forks](https://img.shields.io/github/forks/chrisns/docker-node-sonos-http-api.svg)](https://github.com/chrisns/docker-node-sonos-http-api/network)
[![GitHub stars](https://img.shields.io/github/stars/chrisns/docker-node-sonos-http-api.svg)](https://github.com/chrisns/docker-node-sonos-http-api/stargazers)
[![GitHub license](https://img.shields.io/badge/license-MIT-blue.svg)](https://raw.githubusercontent.com/chrisns/docker-node-sonos-http-api/master/LICENSE)
[![Docker Stars](https://img.shields.io/docker/stars/chrisns/docker-node-sonos-http-api.svg)](https://hub.docker.com/r/chrisns/docker-node-sonos-http-api)
[![Docker Pulls](https://img.shields.io/docker/pulls/chrisns/docker-node-sonos-http-api.svg)](https://hub.docker.com/r/chrisns/docker-node-sonos-http-api)
[![Docker Automated buil](https://img.shields.io/docker/automated/chrisns/docker-node-sonos-http-api.svg)](https://hub.docker.com/r/chrisns/docker-node-sonos-http-api)
![Docker Image CI](https://github.com/chrisns/docker-node-sonos-http-api/workflows/Docker%20Image%20CI/badge.svg?branch=master)

## Usage
Refer to https://github.com/jishi/node-sonos-http-api for all the configuration detail

First create the local directories and the settings file:
```shell
mkdir clips
mkdir cache
mkdir presets
curl https://raw.githubusercontent.com/jishi/node-sonos-http-api/master/presets/example.json > presets/example.json
echo {} > settings.json
```

Then run the docker image:
```shell
docker run \
  --net=host \
  --name sonos \
  --restart=always \
  -d \
  -v `pwd`/settings.json:/app/settings.json \
  -v `pwd`/clips:/app/static/clips \
  -v `pwd`/cache:/app/cache \
  -v `pwd`/presets:/app/presets \
  chrisns/docker-node-sonos-http-api
```

If you want to run in a swarm see an example setup here: https://github.com/pinked/clustered_sonos. The important thing is using the *host* networking interface so that it can discover your Sonos devices.

If you're looking this as part of a bigger home automation piece you might also want to look at [my MQTT hack job](https://github.com/chrisns/sonos-mqtt).

## Stop an announcement

Call MCP `stop-sonos-announcement` with the original destination, for example `{"targetType":"room","target":"Living Room"}`, `{"targetType":"preset","target":"Dinner"}` or `{"targetType":"all"}`. The corresponding rebuilt backend routes are `GET /stopannouncement/room/Living%20Room`, `GET /stopannouncement/preset/Dinner` and `GET /stopannouncement/all`. All matches only announcements started with sayall or clipall.

The response reports the number of matching requests cancelled. Zero means none were active. Room names are case-insensitive. Preset names require exact case. Cancellation during synthesis prevents later playback. An in-flight speaker command can finish before restoration. Overlapping playback in the same original group or during grouped announcements returns an error. Tracking is local to the running backend and clears on restart.

## Discover speech and playback capabilities

Call MCP `get-sonos-capabilities` with `{}` or send `GET /sonos-capabilities` to the rebuilt Sonos image. Discovery reads the backend configuration without contacting speech services or playing audio. It works before a speaker is discovered.

* `defaultProvider` follows the loaded legacy provider order when the language argument is omitted. OpenAI always requires an explicit selector.
* `providers` reports configuration flags, default voice or language, engine and locally known voices. An empty voice list means no local catalog. A null value means no known selection. An enabled provider can still fail due to missing permissions, invalid credentials or an unsupported voice.
* `providers.openai` includes selector syntax, delivery support and its character limit. Check `enabled` separately.
* `audio.speech` and `audio.clips` describe announcements and existing file playback. `audio.soundEffects` and `audio.music` are false because this backend does not generate either. `targets` lists destinations and `volume` lists destinations supporting custom volume.

Successful speech requests return `speech` with the provider, voice and engine selected for synthesis, including cache hits. Language-based providers also return the language. For example, Polly with `AmyNeural` reports `{"provider":"polly","voice":"Amy","engine":"neural"}`. The MCP `language` field still records the requested selector. Older backends can continue ordinary speech with `speech: null` when they omit metadata. Discovery reports an error if unavailable and MCP declines styled speech before playback if support cannot be verified.

## Optional OpenAI speech

The image wraps the pinned Sonos downloader at build time. Existing language and voice choices still use the original providers. Only use an OpenAI selector for text you authorize sending to OpenAI. Tell listeners that the voice is AI-generated.

1. Use a checkout with the pinned `node-sonos` submodule populated and rebuild the Sonos image. The build installs `ws` for Realtime and LAME for MP3 encoding.
2. Supply `OPENAI_SECRET` through the Sonos container's runtime environment using your secret manager. The example Compose service forwards it from the host. Leave it empty to disable OpenAI. Keep the key out of URLs, MCP arguments, build arguments and tracked files.
3. Set the existing language or voice argument to `openai:marin` for an explicit voice or `openai` for the server's `OPENAI_VOICE` (default `marin`). For example, these HTTP paths trigger speech and can incur API charges.

```text
/Office/say/Dinner%20is%20ready/openai:marin/35
/sayall/Dinner%20is%20ready/openai/35
/saypreset/Dinner%20Bell/Dinner%20is%20ready/openai:cedar
```

For MCP, use `speak-on-sonos` with `{"targetType":"room","target":"Office","text":"Dinner is ready","language":"openai:marin","volume":35}`. The MCP sidecar waits up to 45 seconds by default. Speech synthesis may continue after a timeout.

For vocal style, add `"deliveryInstructions":"Warm and slow, with a short pause after the greeting."` to the MCP arguments or append `?deliveryInstructions=Warm%20and%20slow` to an OpenAI speech path. Use one nonblank line of up to 500 characters. Directions go to OpenAI separately from the spoken script. MCP applies its usual whitespace normalization to the script. Changing directions selects a separate cache entry. Avoid sensitive content in either field because request URLs may be logged.

The server requests a verbatim reading from `gpt-realtime-2.1-mini` and converts 24 kHz mono PCM to MP3. Review important announcements for accuracy. Explicit OpenAI requests fail on missing credentials, unsupported voices, provider errors or a 30-second Realtime timeout. They never fall back to another provider.

The server retains up to 64 OpenAI MP3s in `static/tts`, keyed by script and synthesis settings. The HTTP API serves these files under `/tts/`. Restrict access to trusted clients because callers can trigger paid synthesis and request URLs can expose the script in logs.

For ElevenLabs, the rebuilt image also includes the model and synthesis settings in cache identity. Older ElevenLabs files lack this information, so the first matching request after upgrade can incur a new synthesis charge.

Run `node --test openai/provider.test.js openai/image.test.js` with LAME on PATH and the pinned submodule initialized. The offline tests use simulated events, silence and a temporary copy of the image overlay with mocked playback.

## Updating the `node-sonos` submodule

This repository tracks `node-sonos/` as a Git submodule. If you change files inside `node-sonos/`, you need two commits:

1. A commit in the `node-sonos` repository itself
2. A commit in this repository that updates the recorded submodule pointer

Commit and push the submodule first:

```bash
cd node-sonos
git status
git add --all
git commit -m "Describe the node-sonos change"
```

If `git status` shows a detached `HEAD`, create or switch to a branch before committing:

```bash
cd node-sonos
git switch -c your-branch-name
```

Then commit the updated submodule reference in the parent repository:

```bash
cd ..
git add node-sonos
git commit -m "Update node-sonos submodule"
git push
```

If the `node-sonos` commit was already pushed earlier, you can skip the submodule `git push` and only commit the updated `node-sonos` pointer in the parent repository.

## [Custom] Use AWS Polly (TTS) with the Docker Image having Sonos HTTP API enabled to use the neural engine

### Installation

```
mkdir clips cache presets

curl https://raw.githubusercontent.com/jishi/node-sonos-http-api/master/presets/example.json > presets/example.json

echo {} > settings.json
OR
{
  "aws": {
    "credentials": {
      "region": "ap-southeast-2",
      "accessKeyId": "EXAMPLE",
      "secretAccessKey": "ExampleExampleExampleExampleExample"
    },
    "name": "Kendra"
  }
}

cp docker-compose.example.yml docker-compose.yml

docker-compose up -d
```

### References

- https://github.com/jishi/node-sonos-http-api#aws-polly
- https://github.com/jishi/node-sonos-http-api
- https://www.voicerss.org/personel/
- https://github.com/chrisns/docker-node-sonos-http-api

MCP TEXT SERVER
---------------

An isolated MCP sidecar lives in `mcp/`. It does not change the legacy Sonos HTTP API process or runtime requirements.

Requirements:

* Node 20 or newer for the `mcp/` package

Install and run it from the sidecar directory:

```bash
cd mcp
npm install
npm start
```

The server listens on `http://127.0.0.1:3101/mcp` by default.

Best way to use the MCP server in VS Code:

1. Start the server with Docker Compose if you want the full stack and the default workspace port mapping:

```bash
docker compose up -d
```

If you only want the MCP sidecar during local development, run it directly instead:

```bash
cd mcp
npm install
npm start
```

2. Register the server in VS Code.

Create `.vscode/mcp.json` in this workspace, or open your user-level MCP configuration with the `MCP: Open User Configuration` command, and add this server:

```json
{
  "servers": {
    "sonos-http-api": {
      "type": "http",
      "url": "http://127.0.0.1:33101/mcp"
    }
  }
}
```

Use `http://127.0.0.1:3101/mcp` instead if you run the sidecar directly with `cd mcp && npm start` instead of Docker Compose.

3. In VS Code, run `MCP: List Servers` if you want to confirm the server is visible, then start or trust `sonos-http-api` when prompted.

4. Open Chat and use the MCP tools directly in a prompt. Good first prompts are:

```text
Use process-chat-text on: "  Hello   team  "
```

```text
Use play-sonos-clip to play "doorbell.mp3" in room "Office".
```

```text
Use list-sonos-rooms to show the available Sonos rooms.
```

```text
Use speak-on-sonos to say "Dinner is ready" in room "Bedroom".
```

```
Use speak-on-sonos to say "Hello, world." on all Sonos speakers with voice "Amy" at volume 75.
```

If you want VS Code to restart MCP servers automatically when configuration changes, add this to your VS Code `settings.json`:

```json
{
  "chat.mcp.autoStart": true
}
```

Environment variables:

* `MCP_HOST` overrides the bind host
* `MCP_PORT` overrides the port
* `MCP_PATH` overrides the MCP route path
* `SONOS_API_BASE_URL` points the sidecar at the Sonos HTTP API and defaults to `http://127.0.0.1:5005`
* `SONOS_API_TIMEOUT_MS` overrides the Sonos API request timeout in milliseconds (default `45000`)

To check the configured timeout with an 11-second mock speech response, run this from the MCP directory. It uses only a local mock server and does not play audio.

```sh
RUN_DELAYED_SONOS_TEST=1 node --test --test-name-pattern="11-second mock speech" test/sonos-api-client.test.js
```

The sidecar exposes five tools.

* `process-chat-text` validates and normalizes one plain UTF-8 string intended for a chat session
* `get-sonos-capabilities` reports runtime speech and audio options without playing anything
* `list-sonos-rooms` lists the currently discovered Sonos rooms with room and group details that can be reused in later MCP calls
* `speak-on-sonos` delegates plain-text announcements to the existing Sonos HTTP API for one room, all rooms, or a preset
* `play-sonos-clip` delegates clip playback to the existing Sonos HTTP API for one room, all rooms, or a preset

MCP playback defaults to all rooms at volume 70. With explicit authorization to send text and delivery directions to OpenAI, use `{"text":"Dinner is ready"}` with `speak-on-sonos` for `openai:sage`. Charges may apply. For a local clip, use `{"clipName":"bell.mp3"}` with `play-sonos-clip`. Set `targetType` to `room` with a named `target` for one room. Explicit volume 0 is valid. Stop requires an explicit destination.

`get-sonos-capabilities` reports these settings under `mcpDefaults`. Its `language` applies only to speech. `defaultProvider` describes direct HTTP requests with no selector.

Client expectations:

* Send one plain text string in the `text` argument
* Do not send serialized JSON objects, arrays, transcripts, files, or multimodal payloads
* Empty strings and null bytes are rejected
* Room and preset playback targets must be supplied per tool call
* Preset-based playback does not support custom volume overrides because the legacy API does not accept them

When running the bundled Docker Compose stack on Linux, the `mcp` service now resolves the host-networked Sonos API through `host.docker.internal`. Override `SONOS_API_BASE_URL` if your deployment uses a different reachable address.

Run the sidecar tests with:

```bash
cd mcp
npm test
```

Run a live speech smoke test against a running MCP sidecar with explicit inputs:

```bash
cd mcp
SMOKE_TARGET_TYPE=room \
SMOKE_TARGET=Office \
SMOKE_TEXT='Sonos MCP smoke test' \
npm run smoke:speak
```

Optional smoke-test environment variables:

* `MCP_SERVER_URL` overrides the MCP endpoint and defaults to `http://127.0.0.1:3101/mcp`
* `SMOKE_LANGUAGE` passes an optional language or voice to `speak-on-sonos`
* `SMOKE_VOLUME` passes an optional announce volume from 0 to 100

The smoke test performs a real `speak-on-sonos` call, so it should only be run when you intend to trigger live Sonos playback.

Run a live clip smoke test with the same target options:

```bash
cd mcp
SMOKE_TARGET_TYPE=room \
SMOKE_TARGET=Office \
SMOKE_CLIP_NAME=doorbell.mp3 \
npm run smoke:clip
```

The clip smoke test performs a real `play-sonos-clip` call. `SMOKE_VOLUME` is optional for room and all-player playback, but not supported for preset clip playback.

Run both live smoke steps in sequence against the same target:

```bash
cd mcp
SMOKE_TARGET_TYPE=room \
SMOKE_TARGET=Office \
SMOKE_TEXT='Sonos MCP smoke test' \
SMOKE_CLIP_NAME=doorbell.mp3 \
npm run smoke:all
```

The combined smoke command runs `speak-on-sonos` first and `play-sonos-clip` second using the same target and optional `SMOKE_LANGUAGE` and `SMOKE_VOLUME` inputs.
