import type { Permission } from "./types";

export interface AccessibilityStatus {
  label: "On" | "Off";
  state: "on" | "off";
}

export function accessibilityStatus(permission: Permission): AccessibilityStatus {
  const granted = permission === "granted";
  return { label: granted ? "On" : "Off", state: granted ? "on" : "off" };
}
