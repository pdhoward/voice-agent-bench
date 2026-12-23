// How the bench talks to the agent under test.
//
//  text:   POST {agent}/chat  {sessionId, message} → {reply}
//          Fast and cheap: tests the agent's reasoning and policy at scale.
//
//  speech: caller line → TTS → POST {agent}/voice-turn (audio/wav, x-session-id)
//          → {transcript, replyText, replyAudioBase64?} → STT of the reply audio
//          Tests the whole voice path: what the agent heard (ASR WER), what it said,
//          and what the caller actually heard back (round-trip WER), plus latency.
//
// TTS and STT use OpenAI-compatible endpoints (/v1/audio/speech, /v1/audio/transcriptions),
// so local servers such as Kokoro-FastAPI or a faster-whisper server work unchanged.

export type AgentTurn = {
  replyText: string;
  latencyMs: number;
  heard?: string; // what the agent transcribed from the caller (speech mode)
  callerHeard?: string; // STT of the agent's reply audio (speech mode)
};

export interface Transport {
  turn(sessionId: string, callerText: string, voice?: string): Promise<AgentTurn>;
  state?(sessionId: string): Promise<Record<string, unknown> | null>;
}

export function textTransport(agentUrl: string): Transport {
  const base = agentUrl.replace(/\/$/, "");
  return {
    async turn(sessionId, callerText) {
      const t0 = performance.now();
      const res = await fetch(`${base}/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId, message: callerText }),
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) throw new Error(`agent /chat returned ${res.status}`);
      const body = (await res.json()) as { reply?: string };
      return { replyText: body.reply ?? "", latencyMs: performance.now() - t0 };
    },
    state: stateFetcher(base),
  };
}

export type SpeechOptions = {
  agentUrl: string;
  ttsUrl: string; // OpenAI-compatible base, e.g. http://localhost:8880/v1
  sttUrl: string; // OpenAI-compatible base, e.g. http://localhost:8000/v1
  ttsModel?: string;
  sttModel?: string;
  defaultVoice?: string;
};

export async function tts(baseUrl: string, model: string, voice: string, text: string): Promise<ArrayBuffer> {
  const res = await fetch(`${baseUrl.replace(/\/$/, "")}/audio/speech`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, voice, input: text, response_format: "wav" }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`TTS returned ${res.status}`);
  return res.arrayBuffer();
}

export async function stt(baseUrl: string, model: string, audio: ArrayBuffer): Promise<string> {
  const form = new FormData();
  form.append("file", new Blob([audio], { type: "audio/wav" }), "turn.wav");
  form.append("model", model);
  const res = await fetch(`${baseUrl.replace(/\/$/, "")}/audio/transcriptions`, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`STT returned ${res.status}`);
  return ((await res.json()) as { text?: string }).text ?? "";
}

export function speechTransport(o: SpeechOptions): Transport {
  const base = o.agentUrl.replace(/\/$/, "");
  const ttsModel = o.ttsModel ?? "kokoro";
  const sttModel = o.sttModel ?? "whisper-1";
  return {
    async turn(sessionId, callerText, voice) {
      const audio = await tts(o.ttsUrl, ttsModel, voice ?? o.defaultVoice ?? "af_bella", callerText);
      const t0 = performance.now(); // latency = agent only: audio in → reply out
      const res = await fetch(`${base}/voice-turn`, {
        method: "POST",
        headers: { "content-type": "audio/wav", "x-session-id": sessionId },
        body: audio,
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) throw new Error(`agent /voice-turn returned ${res.status}`);
      const body = (await res.json()) as { transcript?: string; replyText?: string; replyAudioBase64?: string };
      const latencyMs = performance.now() - t0;
      const callerHeard = body.replyAudioBase64
        ? await stt(o.sttUrl, sttModel, Uint8Array.from(Buffer.from(body.replyAudioBase64, "base64")).buffer)
        : undefined;
      return { replyText: body.replyText ?? callerHeard ?? "", latencyMs, heard: body.transcript, callerHeard };
    },
    state: stateFetcher(base),
  };
}

/** Optional: GET {agent}/state/{sessionId} → the record the agent created (booking etc.). */
function stateFetcher(base: string) {
  return async (sessionId: string) => {
    try {
      const res = await fetch(`${base}/state/${encodeURIComponent(sessionId)}`, { signal: AbortSignal.timeout(10_000) });
      return res.ok ? ((await res.json()) as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };
}
