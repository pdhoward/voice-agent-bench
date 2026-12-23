#!/usr/bin/env node
// node src/cli.ts generate --spec scenarios/booking.json [--count 500] [--seed 7] > convs.json
// node src/cli.ts run --spec scenarios/booking.json --agent http://localhost:3030 [--concurrency 8]
// node src/cli.ts run --spec ... --agent ... --mode speech --tts http://localhost:8880/v1 --stt http://localhost:8000/v1

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { generate, type Spec } from "./generate.ts";
import { report, runAll } from "./run.ts";
import { speechTransport, textTransport } from "./transports.ts";

const [command, ...rest] = process.argv.slice(2);
const { values } = parseArgs({
  args: rest,
  options: {
    spec: { type: "string" },
    count: { type: "string" },
    seed: { type: "string" },
    agent: { type: "string" },
    mode: { type: "string", default: "text" },
    tts: { type: "string" },
    stt: { type: "string" },
    concurrency: { type: "string", default: "8" },
    out: { type: "string", default: "results" },
  },
});

if (!values.spec || !["generate", "run"].includes(command ?? "")) {
  console.error("usage: node src/cli.ts <generate|run> --spec <spec.json> [--agent <url>] [--mode text|speech]");
  process.exit(2);
}
const spec = JSON.parse(await readFile(values.spec, "utf8")) as Spec;
if (values.count) spec.count = Number(values.count);
if (values.seed) spec.seed = Number(values.seed);
const convs = generate(spec);

if (command === "generate") {
  process.stdout.write(JSON.stringify(convs, null, 2));
} else {
  if (!values.agent) throw new Error("--agent is required for run");
  const transport = values.mode === "speech"
    ? speechTransport({ agentUrl: values.agent, ttsUrl: values.tts ?? "http://localhost:8880/v1", sttUrl: values.stt ?? "http://localhost:8000/v1" })
    : textTransport(values.agent);
  let done = 0;
  const { scores, wallClockMs } = await runAll(transport, convs, Number(values.concurrency), (s) => {
    done++;
    if (!s.pass || done % 25 === 0) console.error(`${done}/${convs.length} ${s.pass ? "✓" : "✗"} ${s.id}`);
  });
  const md = report(scores, wallClockMs);
  await mkdir(values.out!, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  await writeFile(`${values.out}/${stamp}.json`, JSON.stringify(scores, null, 2));
  await writeFile(`${values.out}/${stamp}.md`, md);
  console.log(md);
}
