export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs" || process.env.NEXT_PHASE === "phase-production-build") return;
  const { startTextStorage } = await import("./server/privacy/text-storage");
  startTextStorage();
}
