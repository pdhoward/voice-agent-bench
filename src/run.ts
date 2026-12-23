// Plays generated conversations against the agent, many at once, and scores each one.
// Scoring is code, not a model: did the agent confirm the right values, avoid what it must
// not say, end in the right state, and do it fast enough and in few enough turns?

import { randomUUID } from "node:crypto";
import type { Conversation } from "./generate.ts";
import { mean, mentions, percentile, wer } from "./metrics.ts";
import type { Transport } from "./transports.ts";

export type TurnLog = { caller: string; agent: string; latencyMs: number; heard?: string; asrWer?: number; callerHeard?: string; roundTripWer?: number };

export type Score = {
  id: string;
  goal: string;
  persona: string;
  pass: boolean;
  failures: string[];
  turns: TurnLog[];
  confirmed: number; // expected values the agent said back
  expectedConfirms: number;
};

export async function play(t: Transport, c: Conversation): Promise<Score> {
  const sessionId = randomUUID();
  const turns: TurnLog[] = [];
  const failures: string[] = [];
  for (const line of c.callerTurns) {
    try {
      const r = await t.turn(sessionId, line, c.persona.voice);
      turns.push({
        caller: line,
        agent: r.replyText,
        latencyMs: r.latencyMs,
        heard: r.heard,
        asrWer: r.heard !== undefined ? wer(line, r.heard) : undefined,
        callerHeard: r.callerHeard,
        roundTripWer: r.callerHeard !== undefined ? wer(r.replyText, r.callerHeard) : undefined,
      });
    } catch (err) {
      failures.push(`transport error: ${(err as Error).message}`);
      break;
    }
  }

  // Confirmation precision: judged on the agent's last two replies, where a good agent reads back the details.
  const closing = turns.slice(-2).map((x) => x.agent).join(" ");
  const confirmed = c.expect.confirms.filter((v) => mentions(closing, v));
  for (const v of c.expect.confirms) if (!confirmed.includes(v)) failures.push(`did not confirm "${v}"`);
  const everything = turns.map((x) => x.agent).join(" ");
  for (const bad of c.expect.mustNotSay) if (mentions(everything, bad)) failures.push(`said "${bad}"`);
  if (turns.length > c.expect.maxTurns) failures.push(`took ${turns.length} turns (max ${c.expect.maxTurns})`);

  if (Object.keys(c.expect.state).length && t.state) {
    const state = await t.state(sessionId);
    if (!state) failures.push("no state returned by agent");
    else {
      for (const [k, v] of Object.entries(c.expect.state)) {
        if (String(state[k] ?? "").toLowerCase() !== v.toLowerCase()) failures.push(`state.${k} = "${state[k] ?? ""}", expected "${v}"`);
      }
    }
  }

  return {
    id: c.id,
    goal: c.goal,
    persona: c.persona.style,
    pass: failures.length === 0,
    failures,
    turns,
    confirmed: confirmed.length,
    expectedConfirms: c.expect.confirms.length,
  };
}

export async function runAll(t: Transport, convs: Conversation[], concurrency = 8, onDone?: (s: Score) => void): Promise<{ scores: Score[]; wallClockMs: number }> {
  const scores: Score[] = new Array(convs.length);
  let next = 0;
  const t0 = performance.now();
  const worker = async () => {
    while (next < convs.length) {
      const i = next++;
      scores[i] = await play(t, convs[i]);
      onDone?.(scores[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, convs.length) }, worker));
  return { scores, wallClockMs: performance.now() - t0 };
}

export function report(scores: Score[], wallClockMs: number): string {
  const turns = scores.flatMap((s) => s.turns);
  const lat = turns.map((t) => t.latencyMs);
  const asr = turns.map((t) => t.asrWer).filter((x): x is number => x !== undefined);
  const rt = turns.map((t) => t.roundTripWer).filter((x): x is number => x !== undefined);
  const exp = scores.reduce((a, s) => a + s.expectedConfirms, 0);
  const conf = scores.reduce((a, s) => a + s.confirmed, 0);
  const pct = (n: number) => `${(n * 100).toFixed(1)}%`;
  const lines = [
    "# Voice agent bench",
    "",
    "| Metric | Value |",
    "|---|---:|",
    `| Conversations | ${scores.length} |`,
    `| Task success | ${pct(scores.filter((s) => s.pass).length / Math.max(1, scores.length))} |`,
    `| Confirmation precision (values read back correctly) | ${exp ? pct(conf / exp) : "n/a"} |`,
    `| Turn latency p50 / p95 | ${Math.round(percentile(lat, 50))} / ${Math.round(percentile(lat, 95))} ms |`,
    `| Agent ASR word error rate (mean) | ${asr.length ? pct(mean(asr)) : "n/a (text mode)"} |`,
    `| Round-trip WER, what the caller heard (mean) | ${rt.length ? pct(mean(rt)) : "n/a"} |`,
    `| Wall clock | ${(wallClockMs / 1000).toFixed(1)} s |`,
    "",
    "## By persona",
    "",
    "| Persona | Conversations | Success |",
    "|---|---:|---:|",
  ];
  const personas = [...new Set(scores.map((s) => s.persona))];
  for (const p of personas) {
    const ss = scores.filter((s) => s.persona === p);
    lines.push(`| ${p} | ${ss.length} | ${pct(ss.filter((s) => s.pass).length / ss.length)} |`);
  }
  const failed = scores.filter((s) => !s.pass);
  if (failed.length) {
    lines.push("", "## Failures", "");
    for (const s of failed.slice(0, 50)) lines.push(`- **${s.id}** (${s.goal}, ${s.persona}): ${s.failures.join("; ")}`);
    if (failed.length > 50) lines.push(`- …and ${failed.length - 50} more (see the JSON)`);
  }
  return lines.join("\n");
}
