// A singleton is scoped to the host runtime. MV3 may terminate its service
// worker; a new runtime creates a new singleton and initializes a fresh engine.
// A failed start is forgotten, so the next call tries again.
export function createLazySingleton<T>(initialize: () => Promise<T>): () => Promise<T> {
  let instance: Promise<T> | null = null;
  return () => {
    if (!instance) {
      const started = Promise.resolve().then(initialize);
      instance = started;
      started.catch(() => { if (instance === started) instance = null; });
    }
    return instance;
  };
}
