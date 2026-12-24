// Irregular English forms. A task that hides a word must not show "came up"
// for "come up", and that is checked here, not by a model. Regular endings are
// known to the expression matcher already. The base form comes first.
const IRREGULAR_FORMS = `
be am is are was were been being
become became
begin began begun beginning
bend bent
bet betting
bind bound
bite bit bitten
bleed bled
blow blew blown
break broke broken
bring brought
build built
burn burnt
buy bought
catch caught
choose chose chosen choosing
come came coming
cost costing
cut cutting
deal dealt
dig dug digging
do does did done doing
draw drew drawn
dream dreamt
drink drank drunk
drive drove driven driving
dwell dwelt
eat ate eaten
fall fell fallen
feed fed
feel felt
fight fought
find found
fit fitting
flee fled
fly flew flown flies
forbid forbade forbidden
forget forgot forgotten forgetting
forgive forgave forgiven
freeze froze frozen
get got gotten getting
give gave given giving
go went gone goes going
grow grew grown
hang hung
have has had having
hear heard
hide hid hidden hiding
hit hitting
hold held
hurt hurting
keep kept
kneel knelt
know knew known
lay laid
lead led
lean leant
learn learnt
leave left leaving
lend lent
let letting
lie lay lain lying
light lit
lose lost losing
make made making
mean meant
meet met
pay paid
put putting
quit quitting
read reading
ride rode ridden riding
ring rang rung
rise rose risen rising
run ran running
say said
see saw seen
seek sought
sell sold
send sent
set setting
sew sewn
shake shook shaken
shine shone
shoot shot
show shown
shrink shrank shrunk
shut shutting
sing sang sung
sink sank sunk
sit sat sitting
sleep slept
slide slid
speak spoke spoken
spell spelt
spend spent
spill spilt
spin spun
split splitting
spoil spoilt
spread spreading
spring sprang sprung
stand stood
steal stole stolen
stick stuck
strike struck
swear swore sworn
sweep swept
swim swam swum swimming
swing swung
take took taken taking
teach taught
tear tore torn
tell told
think thought
throw threw thrown
understand understood
upset upsetting
wake woke woken waking
wear wore worn
weep wept
win won winning
wind wound
withdraw withdrew withdrawn
write wrote written writing
child children
foot feet
half halves
knife knives
leaf leaves
life lives
loaf loaves
man men
mouse mice
person people
shelf shelves
thief thieves
tooth teeth
wife wives
woman women
good better best
bad worse worst
far further furthest farther
`.trim().split("\n").map((line) => line.split(" "));

const BY_BASE = new Map(IRREGULAR_FORMS.map((group) => [group[0], [group]]));
const BY_FORM = new Map<string, string[][]>();
for (const group of IRREGULAR_FORMS) for (const form of group) BY_FORM.set(form, [...(BY_FORM.get(form) ?? []), group]);

const PREFIXES = ["under", "over", "out", "re", "mis"];

// Every irregular form of a word, itself included. "lay" is a verb of its own
// and the past of "lie"; a base form is read as itself.
export function irregularForms(word: string): string[] {
  const own = word.toLowerCase();
  const found = BY_BASE.get(own) ?? BY_FORM.get(own);
  if (found) return [...new Set([own, ...found.flat()])];
  // "overtake" and "rebuild" change like the verb inside them.
  for (const prefix of PREFIXES) {
    const inner = own.startsWith(prefix) ? own.slice(prefix.length) : "";
    const group = inner.length > 2 ? BY_FORM.get(inner)?.[0] : undefined;
    if (group) return [...new Set([own, ...group.map((form) => prefix + form)])];
  }
  return [own];
}

// "thought", "went", "written": a form that is never the base of another verb.
export function isIrregularPast(word: string): boolean {
  return !BY_BASE.has(word) && !word.endsWith("ing") && !word.endsWith("s") && BY_FORM.has(word);
}
