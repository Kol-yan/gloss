// Harper gives a bare verb after "she" its present ending ("go" -> "goes") even
// when the same clause says "yesterday". The past form is the right fix there.

const IRREGULAR_PAST: Readonly<Record<string, string>> = {
  arise: "arose", awake: "awoke", bear: "bore", beat: "beat", become: "became",
  begin: "began", bend: "bent", bet: "bet", bind: "bound", bite: "bit",
  blow: "blew", break: "broke", breed: "bred", bring: "brought", build: "built",
  burn: "burned", burst: "burst", buy: "bought", catch: "caught", choose: "chose",
  come: "came", cost: "cost", creep: "crept", cut: "cut", deal: "dealt",
  dig: "dug", do: "did", draw: "drew", dream: "dreamed", drink: "drank",
  drive: "drove", eat: "ate", fall: "fell", feed: "fed", feel: "felt",
  fight: "fought", find: "found", fly: "flew", forbid: "forbade", forget: "forgot",
  forgive: "forgave", freeze: "froze", get: "got", give: "gave", go: "went",
  grind: "ground", grow: "grew", hang: "hung", have: "had", hear: "heard",
  hide: "hid", hit: "hit", hold: "held", hurt: "hurt", keep: "kept",
  kneel: "knelt", know: "knew", lay: "laid", lead: "led", lean: "leaned",
  learn: "learned", leave: "left", lend: "lent", let: "let", lie: "lay",
  light: "lit", lose: "lost", make: "made", mean: "meant", meet: "met",
  pay: "paid", put: "put", read: "read", ride: "rode", ring: "rang",
  rise: "rose", run: "ran", say: "said", see: "saw", seek: "sought",
  sell: "sold", send: "sent", set: "set", shake: "shook", shine: "shone",
  show: "showed", shrink: "shrank", shut: "shut", sing: "sang", sink: "sank",
  sit: "sat", sleep: "slept", slide: "slid", smell: "smelled", speak: "spoke",
  spend: "spent", spill: "spilled", spin: "spun", split: "split", spread: "spread",
  stand: "stood", steal: "stole", stick: "stuck", sting: "stung", strike: "struck",
  swear: "swore", sweep: "swept", swim: "swam", swing: "swung", take: "took",
  teach: "taught", tear: "tore", tell: "told", think: "thought", throw: "threw",
  understand: "understood", wake: "woke", wear: "wore", weave: "wove", weep: "wept",
  win: "won", wind: "wound", write: "wrote",
};

// Regular verbs double the final letter only in this explicit list; other
// regular verbs simply take -ed, so a guess is never made from spelling alone.
const DOUBLING = new Set([
  "stop", "plan", "shop", "drop", "chat", "prefer", "admit", "beg", "grab",
  "pat", "rub", "tap", "wrap", "trip", "slip", "hop", "nod", "step", "clap",
  "drag", "drip", "hug", "jog", "knot", "mop", "pin", "sip", "skip", "snap",
  "sob", "spot", "stir", "trap", "trim", "occur", "refer", "regret", "control",
]);

const NO_PAST = new Set(["be", "can", "could", "will", "would", "shall", "should", "may", "might", "must"]);

// A sentence about a habit or about now keeps the present form.
const HABIT_OR_NOW = /\b(?:every|always|usually|often|never|sometimes|now|today|tomorrow)\b/i;

const PERIOD = "night|week|month|year|morning|afternoon|evening|summer|winter|spring|autumn|fall|weekend|monday|tuesday|wednesday|thursday|friday|saturday|sunday";
const COUNT = "\\d+|an?|a few|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|thirty";
// "since last year" and "last week was hard" name a period; they do not say
// when the verb happened.
const PAST_TIME = new RegExp(
  `(?<!\\b(?:since|from|until|till|than|of|before|about)\\s+)\\b(?:(?:yesterday|last\\s+(?:${PERIOD}))\\b(?!['\\u2019]s|\\s+(?:is|was|were|are|be|been)\\b)|(?:${COUNT})\\s+(?:minute|hour|day|week|month|year)s?\\s+ago\\b)`,
  "giu",
);

// Between the verb and the time word these start another clause, so the time
// belongs to a different verb ("He know what happened yesterday").
const OTHER_CLAUSE = /[^\p{L}\p{N}\s'\u2019]|\b(?:that|what|who|which|how|why|where|when|while|because|if|and|but|or|so|although|i|he|she|we|they|was|were|did|had|has|have|will)\b/iu;

function thirdPerson(base: string): string {
  if (base === "have") return "has";
  if (/(?:s|x|z|ch|sh|o)$/.test(base)) return `${base}es`;
  return /[^aeiou]y$/.test(base) ? `${base.slice(0, -1)}ies` : `${base}s`;
}

function pastForm(base: string): string {
  if (Object.prototype.hasOwnProperty.call(IRREGULAR_PAST, base)) return IRREGULAR_PAST[base];
  if (base.endsWith("e")) return `${base}d`;
  if (/[^aeiou]y$/.test(base)) return `${base.slice(0, -1)}ied`;
  return DOUBLING.has(base) ? `${base}${base.slice(-1)}ed` : `${base}ed`;
}

// The past form for a verb that Harper wants to give a present ending, or null
// when the clause is not clearly about the past. A verb whose past looks like
// its base ("put") returns unchanged: there is nothing to fix.
export function pastTimeReplacement(text: string, start: number, end: number, replacement: string): string | null {
  const original = text.slice(start, end);
  const base = original.toLowerCase();
  if (!/^[a-z]+$/.test(base) || NO_PAST.has(base) || replacement.toLowerCase() !== thirdPerson(base)) return null;
  const from = Math.max(...[".", "!", "?", "\n"].map((mark) => text.lastIndexOf(mark, start - 1))) + 1;
  const length = text.slice(end).search(/[.!?\n]/);
  const before = text.slice(from, start);
  const after = length < 0 ? text.slice(end) : text.slice(end, end + length);
  if (HABIT_OR_NOW.test(before) || HABIT_OR_NOW.test(after)) return null;
  const follows = [...after.matchAll(PAST_TIME)].some((time) => !OTHER_CLAUSE.test(after.slice(0, time.index)));
  const opening = [...before.matchAll(PAST_TIME)].find((time) => !before.slice(0, time.index).trim());
  // "Yesterday, she go": one comma and the subject may stand in between.
  const subject = opening && before.slice(opening[0].length + opening.index).replace(/^\s*,/, "").trim().replace(/^(?:he|she)$/i, "it");
  if (!follows && !(subject && !OTHER_CLAUSE.test(subject))) return null;
  const past = pastForm(base);
  if (original.length > 1 && original === original.toUpperCase()) return past.toUpperCase();
  return original[0] === base[0] ? past : past[0].toUpperCase() + past.slice(1);
}
