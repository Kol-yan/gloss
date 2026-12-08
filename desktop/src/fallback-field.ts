export function focusFallbackField(root: ParentNode): boolean {
  const field = root.querySelector<HTMLElement>("#ai-fallback-field");
  if (!field) return false;

  const control = field.querySelector<HTMLElement>("#ai-fallback") ?? field;
  control.focus();
  field.scrollIntoView?.({ block: "center" });
  return true;
}
