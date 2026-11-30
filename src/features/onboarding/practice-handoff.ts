// The last step of onboarding. The word map's action starts the closing morph; when the morph has really
// ended, onboarding is completed and the learner is routed to practice. Nothing here touches the DOM,
// the router or React, so the flow is tested directly.

export type PracticeHandoffPhase = "idle" | "morphing" | "waiting" | "saving" | "failed" | "opened";

export type PracticeHandoffView = {
  phase: PracticeHandoffPhase;
  // Safe, learner-facing text for a failed save; null when there is nothing to show.
  message: string | null;
  sessionLost: boolean;
};

export type PracticeHandoffCompletion = { ok: true } | { ok: false; code: string; message: string };

export type PracticeHandoff = {
  // The map's action. With autoOpen the morph's end completes onboarding; without it (no words on the line)
  // the learner confirms with open().
  start(options: { autoOpen: boolean }): void;
  morphEnded(): void;
  // Completes onboarding and routes to practice. Also the retry after a failed save.
  open(): void;
  // Back from a closing that is not saving.
  reset(): void;
  // The screen went away: no more reports and no navigation.
  dispose(): void;
};

const SAVE_FAILURE = "We couldn't save that. Please try again.";

export function createPracticeHandoff({ complete, open, report }: {
  complete: () => Promise<PracticeHandoffCompletion>;
  open: () => void;
  report: (view: PracticeHandoffView) => void;
}): PracticeHandoff {
  let phase: PracticeHandoffPhase = "idle";
  let autoOpen = true;
  let disposed = false;
  const show = (next: PracticeHandoffPhase, message: string | null = null, sessionLost = false) => {
    phase = next;
    if (!disposed) report({ phase, message, sessionLost });
  };
  const save = async () => {
    show("saving");
    let result: PracticeHandoffCompletion;
    try {
      result = await complete();
    } catch {
      result = { ok: false, code: "network", message: SAVE_FAILURE };
    }
    if (disposed) return;
    if (result.ok) {
      show("opened");
      open();
    } else if (result.code === "unauthorized") {
      show("failed", null, true);
    } else {
      show("failed", result.message);
    }
  };
  return {
    start(options) {
      if (phase !== "idle") return;
      autoOpen = options.autoOpen;
      show("morphing");
    },
    morphEnded() {
      if (phase !== "morphing") return;
      if (autoOpen) void save();
      else show("waiting");
    },
    open() {
      if (phase !== "idle" && phase !== "waiting" && phase !== "failed") return;
      void save();
    },
    reset() {
      if (phase === "waiting" || phase === "failed") show("idle");
    },
    dispose() {
      disposed = true;
    },
  };
}
