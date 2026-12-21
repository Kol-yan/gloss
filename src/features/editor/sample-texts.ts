// Inputs for the "Try a sample" control. Each sample carries mistakes the
// built-in local checker (Harper, offline) actually finds in local mode:
// misspellings ("recieved", "dont", "exampel") and a repeated word. These
// were verified against checkLocalText (tests/editor-demo-samples.test.ts);
// grammar that needs context ("Yesterday I go ...") is deliberately not
// promised here, because the local checker does not catch it — that is what
// "Check with AI" is for. Expected corrections are not stored here for
// display: the checker decides what to suggest.

export type SampleText = {
  id: string;
  title: string;
  text: string;
};

// A tuple, so the list cannot silently grow or shrink.
export const SAMPLE_TEXTS: readonly [SampleText, SampleText, SampleText] = [
  {
    id: "new-job",
    title: "A new job",
    text: "I started a new job last month. I recieved a kind welcome, and the work is very interesting. I am glad I made the change.",
  },
  {
    id: "coast-day",
    title: "A day at the coast",
    text: "Last weekend, my friend and I took the train to the coast. We walked along the beach for a few hours and ate fresh fish. It was a relaxing day, and the the trip home felt short.",
  },
  {
    id: "morning-walk",
    title: "A morning walk",
    text: "Every morning, I walk my dog before breakfast. I dont listen to music on these walks. It helps me wake up and think about the day ahead.",
  },
];
