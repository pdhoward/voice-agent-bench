# voice-agent-bench

**Test a voice agent at scale: generate thousands of caller conversations, drive them through real text-to-speech and speech-to-text, and score task success, confirmation precision, word error rate and latency.**

A voice agent can sound great in a demo and still book the wrong time for one caller in twenty. You only find that out by playing hundreds of calls, with different voices and speaking styles, and checking every one with code. That is what this does.

```
spec (goals × personas × values, seeded)
   │  generate
   ▼
conversations ──► caller line ──► TTS ──► agent /voice-turn ──► reply audio ──► STT
                                             │                                   │
                                             └─ what it heard (ASR WER)          └─ what the caller heard (round-trip WER)
   ▼
score: confirmed the right values? said anything forbidden? right final state? turns? latency?
```

## What it measures

| Metric | Meaning |
|---|---|
| **Task success** | Conversation met every expectation |
| **Confirmation precision** | Share of expected values (date, time, name) the agent read back correctly |
| **Agent ASR WER** | Word error rate of what the agent heard vs what the caller said |
| **Round-trip WER** | What the caller heard (STT of the reply audio) vs what the agent meant to say |
| **Turn latency p50 / p95** | Audio in to reply out, per turn |
| **By persona** | Success for direct, rambling, changes-mind, spells-name and minimal callers |

The *changes-mind* persona opens with one time and corrects it ("Actually, make that 3 pm instead"). Agents that keep the first value fail.

## Quick start

```bash
git clone https://github.com/pdhoward/voice-agent-bench && cd voice-agent-bench

# 1. See what will be played (same seed, same conversations, every time)
node src/cli.ts generate --spec scenarios/booking.json --count 20

# 2. Text mode: fast, tests reasoning and policy at scale
node src/cli.ts run --spec scenarios/booking.json --agent http://localhost:3030 --concurrency 16

# 3. Speech mode: the whole voice path, with local TTS/STT servers
node src/cli.ts run --spec scenarios/booking.json --agent http://localhost:3030 --mode speech \
  --tts http://localhost:8880/v1 --stt http://localhost:8000/v1
```

TTS and STT use OpenAI-compatible endpoints (`/v1/audio/speech`, `/v1/audio/transcriptions`), so local servers such as Kokoro-FastAPI and faster-whisper servers work as they are. Each persona can use its own voice.

## The agent contract

| Mode | Endpoint | Request | Response |
|---|---|---|---|
| text | `POST /chat` | `{sessionId, message}` | `{reply}` |
| speech | `POST /voice-turn` | WAV body, `x-session-id` header | `{transcript, replyText, replyAudioBase64?}` |
| optional | `GET /state/:sessionId` | | the record the agent created, checked against `expect.state` |

Wrap your agent in a thin adapter if its API differs.

## Write a spec

See [`scenarios/booking.json`](scenarios/booking.json): goals with opening lines and follow-ups, `{placeholders}` filled from value lists, and expectations (`confirms`, `mustNotSay`, `state`, `maxTurns`). Raise `count` to 5,000 and the generator mixes goals, personas and values deterministically from the seed, so you can compare agent versions on identical calls.

## Tests

```bash
npm test
```

The tests run the full pipeline offline against a fake agent, fake TTS and fake STT. They prove that a correct agent passes, that an agent that reads back the wrong time is caught, and that a mishearing ASR shows up in the WER.

## Why

At [Strategic Machines](https://strategicmachines.ai) our machines take bookings by voice and chat, and every change is scored against scripted calls before it goes live. This is the open, generic version of that test bench. MIT licensed. All names and businesses in the samples are fictional.
