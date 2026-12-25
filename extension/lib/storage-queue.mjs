// Settings and dictionary changes read a value and write it back, so they run
// one after another.
let queue = Promise.resolve();

export function queueStorageWrite(task) {
  const result = queue.then(task);
  queue = result.then(() => undefined, () => undefined);
  return result;
}
