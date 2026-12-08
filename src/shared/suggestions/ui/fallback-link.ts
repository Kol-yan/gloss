import type { AiTask } from "../../ai-settings";

const TASK_LABELS: Record<AiTask, string> = {
  dictation: "Dictation",
  writing: "Writing",
  practice: "Practice",
};

export function fallbackSettingsTarget(task: unknown): {
  task: AiTask;
  page: string;
  href: string;
  ariaLabel: string;
} {
  const selectedTask: AiTask = task === "dictation" || task === "writing" || task === "practice"
    ? task
    : "writing";
  const page = `models-${selectedTask}-fallback`;
  return {
    task: selectedTask,
    page,
    href: `gloss://settings/${page}`,
    ariaLabel: `Set a fallback in Settings, ${TASK_LABELS[selectedTask]} tab, Fallback field`,
  };
}

export function fallbackTaskFromSettingsPage(page: string | null): AiTask | null {
  switch (page) {
    case "models-dictation-fallback": return "dictation";
    case "models-writing-fallback": return "writing";
    case "models-practice-fallback": return "practice";
    default: return null;
  }
}
