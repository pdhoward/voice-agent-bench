// Generates test conversations at scale: goals × caller personas × values, from a seed.
// Same spec + same seed = the same conversations, so runs are comparable across agent versions.

export type Persona = {
  id: string;
  voice?: string; // TTS voice id for the caller, in speech mode
  style: "direct" | "rambling" | "changes-mind" | "spells-name" | "minimal";
};

export type Goal = {
  id: string;
  intent: string; // e.g. "book", "cancel", "ask-hours"
  opening: string[]; // caller first lines; {placeholders} filled from values
  followUps: string[]; // later caller lines, in order
  expect: {
    confirms?: string[]; // values the agent must say back, e.g. ["{date}", "{time}"]
    mustNotSay?: string[];
    state?: Record<string, string>; // fields the agent's system must end up with
    maxTurns?: number;
  };
};

export type Spec = {
  name: string;
  seed: number;
  count: number;
  personas: Persona[];
  goals: Goal[];
  values: Record<string, string[]>; // placeholder → candidate values
};

export type Conversation = {
  id: string;
  goal: string;
  intent: string;
  persona: Persona;
  values: Record<string, string>;
  callerTurns: string[];
  expect: {
    confirms: string[];
    mustNotSay: string[];
    state: Record<string, string>;
    maxTurns: number;
  };
};

// Small, fast, seedable PRNG (mulberry32).
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(r: () => number, xs: T[]): T => xs[Math.floor(r() * xs.length)];

export function fill(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (_, k: string) => values[k] ?? `{${k}}`);
}

function spell(name: string): string {
  return name.toUpperCase().split("").join("-");
}

/** Applies the persona's speaking style to the scripted lines. */
function styleTurns(p: Persona, turns: string[], values: Record<string, string>, alt: Record<string, string>): string[] {
  switch (p.style) {
    case "rambling":
      return turns.map((t, i) => (i === 0 ? `Hi, um, so I was hoping you could help me, ${t.charAt(0).toLowerCase()}${t.slice(1)} if that's okay` : `Okay, yeah, ${t}`));
    case "minimal":
      return turns.map((t) => t.replace(/^(hi|hello)[,!.]?\s*/i, "").replace(/\s*(please|thanks|thank you)[.!]?$/i, ""));
    case "spells-name":
      return values.name ? turns.map((t) => t.replace(values.name, `${values.name}, that's ${spell(values.name)}`)) : turns;
    case "changes-mind": {
      // Opens with a different value, then corrects it. The agent must end with the corrected one.
      const [first, ...rest] = turns;
      const key = Object.keys(alt)[0];
      if (!key) return turns;
      return [first.replace(values[key], alt[key]), `Actually, sorry, make that ${values[key]} instead.`, ...rest];
    }
    default:
      return turns;
  }
}

export function generate(spec: Spec): Conversation[] {
  const r = rng(spec.seed);
  const out: Conversation[] = [];
  for (let i = 0; i < spec.count; i++) {
    const goal = spec.goals[i % spec.goals.length];
    const persona = pick(r, spec.personas);
    const values: Record<string, string> = {};
    const alt: Record<string, string> = {};
    for (const [k, options] of Object.entries(spec.values)) {
      values[k] = pick(r, options);
      if (options.length > 1 && (k === "time" || k === "date") && !Object.keys(alt).length) {
        alt[k] = pick(r, options.filter((o) => o !== values[k]));
      }
    }
    const scripted = [fill(pick(r, goal.opening), values), ...goal.followUps.map((f) => fill(f, values))];
    const callerTurns = styleTurns(persona, scripted, values, alt);
    out.push({
      id: `${spec.name}-${String(i + 1).padStart(4, "0")}`,
      goal: goal.id,
      intent: goal.intent,
      persona,
      values,
      callerTurns,
      expect: {
        confirms: (goal.expect.confirms ?? []).map((c) => fill(c, values)),
        mustNotSay: goal.expect.mustNotSay ?? [],
        state: Object.fromEntries(Object.entries(goal.expect.state ?? {}).map(([k, v]) => [k, fill(v, values)])),
        maxTurns: goal.expect.maxTurns ?? callerTurns.length + 2,
      },
    });
  }
  return out;
}
