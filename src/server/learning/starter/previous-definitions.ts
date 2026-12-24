// Definitions that starter entries used to have. A learner who saved such a word
// holds a copy of the old text; `currentStarterMeaning` swaps that copy for the
// corrected one. When you change a definition, add the old text here:
// tests/server/starter-set.test.ts fails until you do.
export const PREVIOUS_DEFINITIONS: Readonly<Record<string, readonly string[]>> = {
  "a lot": ["a large amount"],
  "bring in": ["introduce something new or earn money"],
  "come along": ["arrive or appear at a place"],
  "come on": ["move forward or make progress"],
  "compare": ["look at how things are alike"],
  "doubt": ["a feeling of not being sure"],
  "get through": ["finish a task or reach someone by phone"],
  "go off": ["start ringing or stop working suddenly"],
  "go out": ["leave home for something fun"],
  "in the meantime": ["during the time between now and a later event"],
  "inevitable": ["certain to happen and impossible to avoid"],
  "look after": ["take care of someone"],
  "mature": ["behaving in a sensible adult way"],
  "meticulous": ["very careful about small details"],
  "observe": ["study someone or something by watching over time"],
  "of course": ["used to say yes clearly"],
  "on the way": ["travelling toward a place"],
  "pick up": ["lift something from a surface"],
  "purchase": ["buy something with money"],
  "reconcile": ["make two sides friendly again"],
  "return": ["give a borrowed thing back, or go back to a place"],
  "scrutinize": ["examine something very closely"],
  "set out": ["start a journey with a plan"],
  "sort out": ["solve a problem or organize things"],
};
