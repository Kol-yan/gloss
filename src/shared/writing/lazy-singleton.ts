// A singleton is scoped to the host runtime. MV3 may terminate its service
// worker; a new runtime creates a new singleton and initializes a fresh engine.
export function createLazySingleton<T>(initialize: () => Promise<T>): () => Promise<T> {
  let instance: Promise<T> | null = null;
  return () => {
    instance ??= Promise.resolve().then(initialize);
    return instance;
  };
}
