// How far apart two spellings are. No imports, so every surface can use it.

// Optimal string alignment distance: insert, delete, substitute, and swap two
// neighbours, each costing one.
export function editDistance(a: string, b: string): number {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const d: number[][] = Array.from({ length: rows }, (_, i) => {
    const row = new Array<number>(cols).fill(0);
    row[0] = i;
    return row;
  });
  for (let j = 0; j < cols; j++) d[0][j] = j;
  for (let i = 1; i < rows; i++) {
    for (let j = 1; j < cols; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[rows - 1][cols - 1];
}

// A spelling fix is only worth showing when it looks like the word the learner
// meant: at most 2 edits for words up to 6 letters, 3 up to 10, 4 beyond.
export function looksLikeFix(word: string, candidate: string): boolean {
  const from = word.toLowerCase();
  const limit = from.length <= 6 ? 2 : from.length <= 10 ? 3 : 4;
  return editDistance(from, candidate.toLowerCase()) <= limit;
}
