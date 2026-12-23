import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { generate, rng, type Spec } from "../src/generate.ts";
import { mentions, normalize, wer } from "../src/metrics.ts";
import { report, runAll } from "../src/run.ts";
import { speechTransport, textTransport } from "../src/transports.ts";

const spec = JSON.parse(readFileSync(new URL("../scenarios/booking.json", import.meta.url), "utf8")) as Spec;

// ---- A fake agent + fake TTS/STT on one server, so the whole pipeline runs offline. ----
// "Audio" is just UTF-8 text; the fake ASR can be told to drop a word to simulate mishearing.
function fakeStack(opts: { buggy?: boolean; mishear?: boolean } = {}): Promise<{ server: Server; url: string }> {
  const sessions = new Map<string, Record<string, string>>();
  const v = spec.values;
  const agentReply = (sid: string, said: string) => {
    const s = sessions.get(sid) ?? {};
    sessions.set(sid, s);
    const lower = said.toLowerCase();
    for (const key of ["service", "date", "time", "name"] as const) {
      const hit = v[key].filter((x) => lower.includes(x.toLowerCase())).at(-1);
      if (hit) s[key] = hit;
    }
    if (/what time do you close|are you open/i.test(said)) return "We're open 9 am to 6 pm, Tuesday to Saturday.";
    const time = opts.buggy ? "noon" : s.time;
    if (s.service && s.date && s.time && s.name) return `Booked: ${s.service} on ${s.date} at ${time} for ${s.name}.`;
    return `Sure. ${s.date ? `${s.date}` : ""} ${s.time ? `at ${time}` : ""}. Can I get your name?`;
  };
  return new Promise((resolve) => {
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks);
      const json = (b: unknown) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(b)); };
      if (req.url === "/chat") {
        const { sessionId, message } = JSON.parse(raw.toString());
        return json({ reply: agentReply(sessionId, message) });
      }
      if (req.url === "/voice-turn") {
        let heard = raw.toString("utf8");
        if (opts.mishear) heard = heard.split(" ").slice(1).join(" "); // drops the first word
        const sid = String(req.headers["x-session-id"]);
        const reply = agentReply(sid, heard);
        return json({ transcript: heard, replyText: reply, replyAudioBase64: Buffer.from(reply).toString("base64") });
      }
      if (req.url?.startsWith("/state/")) {
        const s = sessions.get(decodeURIComponent(req.url.slice(7)));
        return s ? json(s) : (res.statusCode = 404, res.end());
      }
      if (req.url === "/v1/audio/speech") return res.end(Buffer.from(JSON.parse(raw.toString()).input));
      if (req.url === "/v1/audio/transcriptions") {
        // Pull the uploaded file out of the multipart body.
        const body = raw.toString("utf8");
        const start = body.indexOf("\r\n\r\n", body.indexOf('filename="turn.wav"')) + 4;
        return json({ text: body.slice(start, body.indexOf("\r\n--", start)) });
      }
      res.statusCode = 404;
      res.end();
    });
    server.listen(0, () => resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }));
  });
}

test("metrics: normalize and WER", () => {
  assert.deepEqual(normalize("Ten thirty, PM!"), ["10", "30", "pm"]);
  assert.equal(wer("book a cut on friday", "book a cut on friday"), 0);
  assert.equal(wer("book a cut on friday", "book cut on monday"), 0.4); // 1 deletion + 1 substitution / 5
  assert.equal(mentions("See you Friday at 3 pm.", "3 pm"), true);
  assert.equal(mentions("See you Friday at 13 pm.", "3 pm"), false);
});

test("generator is deterministic and covers every persona style", () => {
  const a = generate(spec);
  const b = generate(spec);
  assert.deepEqual(a, b);
  assert.equal(a.length, 200);
  assert.deepEqual(new Set(a.map((c) => c.persona.style)), new Set(["direct", "rambling", "changes-mind", "spells-name", "minimal"]));
  const cm = a.find((c) => c.persona.style === "changes-mind" && c.goal === "book-cut")!;
  assert.match(cm.callerTurns[1], /^Actually, sorry, make that/);
  assert.notEqual(rng(1)(), rng(2)());
});

test("text mode: a correct agent passes, a buggy one is caught", async () => {
  const good = await fakeStack();
  const bad = await fakeStack({ buggy: true });
  try {
    const convs = generate({ ...spec, count: 40 });
    const ok = await runAll(textTransport(good.url), convs, 8);
    assert.equal(ok.scores.filter((s) => !s.pass).length, 0, JSON.stringify(ok.scores.find((s) => !s.pass)?.failures));
    const broken = await runAll(textTransport(bad.url), convs, 8);
    const bookings = broken.scores.filter((s) => s.goal === "book-cut");
    assert.ok(bookings.every((s) => !s.pass && s.failures.some((f) => f.startsWith("did not confirm"))));
    assert.match(report(broken.scores, broken.wallClockMs), /## Failures/);
  } finally {
    good.server.close();
    bad.server.close();
  }
});

test("speech mode: ASR and round-trip WER are measured through TTS and STT", async () => {
  const clean = await fakeStack();
  const noisy = await fakeStack({ mishear: true });
  try {
    const convs = generate({ ...spec, count: 10 });
    const mk = (url: string) => speechTransport({ agentUrl: url, ttsUrl: `${url}/v1`, sttUrl: `${url}/v1` });
    const a = await runAll(mk(clean.url), convs, 4);
    assert.ok(a.scores.every((s) => s.turns.every((t) => t.asrWer === 0 && t.roundTripWer === 0)));
    const b = await runAll(mk(noisy.url), convs, 4);
    assert.ok(b.scores.flatMap((s) => s.turns).every((t) => (t.asrWer ?? 0) > 0));
    assert.match(report(b.scores, b.wallClockMs), /Agent ASR word error rate \(mean\) \| \d/);
  } finally {
    clean.server.close();
    noisy.server.close();
  }
});
