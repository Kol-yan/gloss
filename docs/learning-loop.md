# How the learning loop works

gloss records several kinds of evidence. A suggestion or a correct practice
answer can help a word progress, but neither proves independent use. The code
that owns these rules is in `src/server/learning/` and
`src/server/practice/`.

## 1. Add a word to practice

The web editor and the browser extension can suggest expressions. A learner
chooses whether to save an expression and reports whether it is new, known but
unused, or familiar. This report sets the word's starting state; it is not
evidence of independent use. The onboarding Word Check can also add words:
`use` leaves a word out of practice, `know_unused` starts it Ready, and `not_sure`
or `new` starts it Learning.

Onboarding asks for an English level and a language for practice meanings. The
Word Check is a 24-entry self-report round, not a standardized CEFR assessment.
Its level mix is A2 16/B1 8 for A2; A2 4/B1 12/B2 8 for B1; B1 6/B2 8/C1 10
for B2; and B2 6/C1 18 for C1. Previously answered or saved words are skipped.
Answers refine the stored level estimate: the mean of all answers, rounded down
with a tolerance of a fifth of a level. A learner who answers "I use it" almost
everywhere is taken at their word and measured one level above the round.

### First words from the starter set

New words come from the starter set in this order:

1. **Level.** Only words of the learner's level. When the level runs out, the
   next level up follows; a lower level never does.
2. **Frequency.** More common words first. The corpus table decides for single
   words, the curated band for expressions.
3. **Mix.** Topics and kinds (word or expression) take turns.
4. **Word Check answers.** Within a turn, topics the learner knows but does not
   use, or half knows, come before topics they already use.
5. **Learner.** Ties follow a hash of the learner and the word, so two people
   get different lists and one person always gets the same one.

A starter word below the learner's level that they never started is not offered
in rounds, Next up, My words or own-use tracking. This covers words added before
Word Check or before the level changed. The row stays stored. Words the learner
saved, answered in Word Check, practised, rated or moved by hand stay, whatever
their level.

## 2. Practice and spacing

The word engine selects due words using status, frequency, due time, saved-word
priority, Word Check evidence, errors, and daily limits. A full session has
nominal slots for up to three Ready words, three Learning words, and two Active
refreshers; other due words can fill open seats. The exact session can be
shorter when fewer words are due. A word is shown at most twice per day and
for no more than three sessions in a row. Up to three new words can be introduced
in a day, reduced to one when six reviews are due or recent accuracy is below
half after at least four answers.

The stored learning engine has rungs 1–6. The generated exercise pool contains
eight exercises, two for each served rung from 1–4: identify a shown word's
meaning; choose a word for a meaning; fill a sentence gap; then recall the word
from a situation. Engine rungs 5–6 use the rung-4 recall exercise. When generated
exercises are unavailable, code can use a constrained fallback task. The main
word-engine session uses on-screen choices and text fields. A separate
expression-practice path accepts written and spoken responses; spoken audio is
transcribed before that path's evaluation.

### Which task a word gets

The stored rung chooses the task:

| Rung | Task |
|---|---|
| 1 | choose the meaning of the word in a sentence |
| 2 | choose the word for a definition |
| 3 | choose the word for a gap |
| 4 | write the word in a gap |
| 5–6 | write the word from its meaning, a situation or a sentence; use it, for an expression whose meaning is the sum of its parts; explain it, for a word with several senses |

A right answer without help raises the rung by one. A wrong answer and "I don't
know" lower it by one. A hinted or almost right answer leaves it where it is.
What the learner said about the word moves the choice, and where two rules
disagree the easier task wins:

- A word the learner did not know is only recognized in its first three
  meetings. The fourth offers a gap with choices, and writing starts at the
  fifth.
- A word the learner knows but does not use is asked one rung higher, so it is
  written by its third meeting.
- A word in use gets light choices only.
- The task after a miss is easier than the missed one, or on the first two rungs
  the other recognition task. It is never a free sentence.
- Three misses after the learner said they know or use a word lower that answer
  to "seen it before", and the word starts again from recognition. The stored
  answer is not changed. Practice never raises it: only own use, or the
  learner's own answer, calls a word "in use".

Every starter word has a hint in every task where the learner writes the word,
also when no model wrote one: how the word is built, its common phrases with the
word hidden ("a serious …") or a sentence with the word hidden. A hint never
names the first letter or the length. A line that repeats the task or says
nothing is left out alone. A free-sentence task shows the meaning to use under
the word. An explanation task shows the word in a sentence with that meaning
when there is one, and never the definition.

`eval/sim/practice-ladder` prints the hint counts and the path of a word.

A clean, unhinted correct answer raises a non-Active word's rung and follows the
success intervals of 1, 3, 7, then 14 days. A clean Active refresher is due in
14 days. Other evaluated, non-hidden outcomes, including hinted answers, are due
again after one day. When a learner answers "I use it" about a practised word,
it leaves learning, words of the day and Next up, and returns for one check
after 30 days. A correct check plans the next one 30 days later; an error or
"too hard" puts the word back into learning. The answer is a self-report and
never makes a word Active. When an open-ended answer evaluation is unavailable, the
attempt is recorded without changing the word's rung or due date. Hidden words
are not scheduled for practice. A practice answer never makes a word Active.
The intervals order the words; they are not a lesson plan, so no screen names a
return date. My words offers practice for every word that is not hidden. A right
answer before the word's turn leaves that turn where it was, and repeating a
word within a day counts once toward the next interval.

A finished round gives at most one piece of advice. Three misses in a row offer
an easier task: a round of that one word with a recognition task. Three right
answers in a row without help offer to show the word less often: it rests for 30
days, also from words of the day, and Undo takes that back. A word that keeps
failing comes before one that goes well.

These intervals and session limits are product rules, not validated mastery
thresholds.

## 3. Independent use and status

The statuses are Learning, Ready to activate, Active, and Hidden. A word becomes
Active after two accepted independent uses on different UTC days, at least three
days apart. The evidence can come from writing in the web editor or eligible
writing in the extension's Learning view, and from accepted spoken evidence.
Repeated evidence from one document is deduplicated. Practice answers,
Word Check answers, and familiarity reports do not count as independent use.

My words shows status, practice progress, and independent-use evidence. A word
can later leave Active after repeated practice errors; the historical independent
use remains visible.

## 4. Daily words and lesson composition

A learning day starts at the person's midnight, in the time zone of the computer
gloss runs on (`src/server/learning/day.ts`; a self-hosted server can set `TZ`).
After a move to another zone a day that has begun is never given again: it lasts
until the next local midnight, or gives way to the new day at once. Quotas and
spending keep the UTC day.

The daily list offers up to three words the learner understands but does not use
yet. Saved words come first, then Word Check words, then starter words; the list
also considers the learner's level, frequency and recent use. A word used today
rests for 14 days, and an unused word stays on the list for at most two days.
Today's choices are kept until midnight. In a full eight-task lesson, each
daily word not used yet can receive one free-sentence task. A lesson answer is
practice, not independent use. This composition is skipped when there are no
daily words or the sentence-scoring model is unavailable; shorter sessions keep
their usual composition.

Every round goes from recognizing a word to using it, with free sentences last.
The same kind of task comes at most twice in a row when the words allow it. A
word met for the first time starts with a choice, and a word does not get the
same kind of task in two rounds running. The other kind asks for the same skill
or an easier one, so this never turns choosing into writing. A word of the day
that was just missed, or is still only recognized, keeps its easier task.

## 5. Dictation and the learning journal

Batch speech counts the recording duration rounded up to whole seconds against
the learner's `asrSeconds` quota. Realtime dictation reserves and counts audio
in blocks of up to 10 seconds, capped by the remaining daily quota. Cleaning up
the transcript counts as one `proofread` operation. When dictated words are
accepted as independent spoken use, the learning record keeps the word, event
type, document identity and time, not the transcript or audio.

The learning journal is a JSON file a learner can download and later import to
merge learning events into their workspace. It includes progress, practice,
Word Check, daily-word and independent-use events, but not source text, audio,
provider keys or example sentences. Imports merge by event identity; the file is
limited to 8 MiB and 50,000 events. This is a file transfer, not automatic sync.

## 6. Translation language

The Level step lets the learner select a language for practice meanings or
choose no translation. The choice is stored with the learner and can be changed
in Settings. When a practice word needs a translation, the server sends its
English target word, English meaning, and selected language to the text provider.
The result is cached and can appear as a meaning cue in practice.

## 7. Text sent for learning features

The web editor runs Harper checks locally. After a typing pause it can send
changed sentence text, its hash, and local check ranges for detection. Proofreading
sends the text the learner asks to check; the server adds up to eight of the
learner's words with their meanings, so that the answer can offer one of them
where it says what the learner wrote. Opening Learning in the web editor sends
qualifying current text for expression suggestions; the server also supplies up
to 30 of the learner's words and meanings to that provider. Independent-writing checks
send the text and ranges needed to exclude assisted wording. These requests are
learner-bound. An extension selection arrives in a URL fragment, which the
editor consumes and clears. The fragment is not an HTTP request, but after it
loads, the text follows the editor's usual flows: it can be sent for automatic
detection when cloud detection is available, and it can be sent as evidence of
independent writing if it matches a saved expression.

The extension runs local checks on the device. Its cloud detection and
proofreading requests send eligible changed sentence text; words to learn come
back with the proofreading answer, without a request of their own. Opening the
extension's Learning view can send qualifying typed text and assisted ranges to
record independent-use evidence. The extension API sends the gloss session cookie and
learner binding; it does not include the page address, page title, or referrer.
The extension does not store provider keys and does not support visitor BYOK.

For models see [Models](models.md); for provider routes, storage and quotas see
[Architecture](../ARCHITECTURE.md#models-quotas-and-cost-accounting). For hosted setup, see
[Self-hosting](../SELF_HOSTING.md).

## 8. Grammar mistakes, the editor Learning tab, and the starter set

An accepted correction is recorded as a grammar mistake event
(`src/server/grammar/mistakes.ts`, `POST /api/mistakes`); no model is called.
The same edit three times within 14 days becomes a grammar point for practice;
"Not for me" hides it until the mistake recurs three more times. The learner's
sentence context is kept at most 30 days and only when the recorded span
aligns with the original text — a misaligned example is dropped rather than
taught. Undoing an accepted correction (`DELETE`) no longer counts it.

Opening the editor's Learning tab sends qualifying current text for expression
suggestions (`src/features/editor/editor-screen.tsx`); results are cached per
exact text in memory, a stale response never overwrites newer text, and the
tab reports idle/pending/ready/failed/quota/unavailable without blocking
Checks or AI. Saving a suggestion is the learner's choice; it is not evidence
of independent use (see §1, §3).

The starter vocabulary is validated at load and in tests
(`src/server/learning/starter/schema.ts`, `scripts/check-starter-set.ts`):
every entry needs a 2–12-word definition, an example sentence containing the
entry, 3 hint phrases and pronunciation, with no duplicated expressions and
no hint step that leaks the answer. The compiled-in set must stay at or above
650 entries, and every level must hold its largest share of a Word Check round
plus 30 days of new words. Frequency bands derive from
Google Books Ngram data under CC BY 3.0 (see `THIRD_PARTY_NOTICES.md`); the
curated entries themselves are the project's own, under the application
licence.

### How a level is chosen

An entry's level is the level at which most learners already understand it in a
plain sentence. One rule applies to the whole set:

| Level | The entry is |
|---|---|
| A2 | everyday life and basic needs; expressions clear from their simple words (`how much`, `of course`, `wait for`) |
| B1 | ordinary talk about work, travel, plans, feelings and opinions; common phrasal verbs (`deal with`, `look forward to`) |
| B2 | abstract or workplace vocabulary and expressions whose meaning is not visible from the parts (`take for granted`, `evaluate`) |
| C1 | formal, precise or idiomatic, usually with a simpler everyday synonym (`mitigate`, `foot the bill`) |

- Judge the meaning in the entry's own definition, not the word in general.
- A word known across many languages goes one level lower (`mentor`).
- In doubt, take the lower level: a word that is too easy annoys more than a
  rare one, and Word Check asks anyway.
- Levels are our own judgment. Do not copy them from a published word list.

When you change a definition, add the old text to
`src/server/learning/starter/previous-definitions.ts`. Saved words that hold a
copy of it then get the new text; a meaning the learner wrote is never changed.

## 9. Journal events and edge words

Each learner has a stable learning device identity
(`src/server/learning/events.ts`): `eventId` is `deviceId:deviceSeq`, where
`deviceId` is 32 lowercase hex characters and `deviceSeq` is a per-device
sequence from the learner row. Replay orders events by UTC time, then device
ID, then sequence, so imports from several devices merge deterministically.
Import deduplicates by `eventId` and rejects an event whose payload conflicts
with the stored copy; the 8 MiB / 50,000-event limits are in §5.

`GET /api/words/edge` (`src/server/learning/edge-words.ts`) returns at most
three words from today's stored daily list that the learner is close to using
unprompted (accepted independent uses below the Active threshold). It makes
no model call, so the quiet line under the writing field is stable for the
whole day and never changes mid-writing.
