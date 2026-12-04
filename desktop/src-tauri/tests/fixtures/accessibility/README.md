# Synthetic accessibility fixtures

These trees are **explicitly synthetic stress variants**, built from role
shapes to exercise the metadata classifier. They are **never live captures**:
no running application was read, and they carry metadata only (role,
subrole, editability, value-settability) — no text, values, or selections.

## Variants

- `mail_textarea.json` — a plain `AXTextArea` root (ordinary typing place).
- `notes_textarea.json` — same shape as the mail draft case.
- `slack_group_editable.json` — an `AXGroup` root marked editable
  (web-style message box).
- `chrome_webarea_settable.json` — an `AXWebArea` root with `AXValue`
  settable (rich-text contenteditable style).
- `password_secure.json` — a secure text field root that also claims
  editable and settable; secure classification must win.
- `wrapper_editable_nested_password.json` — a plain window holding an
  editable group that itself holds a secure text field: the editable
  middle must not hide the nested password.
- `slider_settable.json` — an `AXSlider` with settable `AXValue`: a numeric
  control that must never count as a text field.

The first five variants hold 70+ nodes with one branch deeper than the
classifier depth limit, so a walk that descends below a terminal root would fail closed on
truncation instead of reading the root itself. The nested-password and
slider variants are minimal metadata-only trees.

## Attribute basis

- Settable probing follows
  [`AXUIElementIsAttributeSettable`](https://developer.apple.com/documentation/applicationservices/1459972-axuielementisattributesettable),
  which answers without reading any value.
- Secure subroles follow
  [`kAXSecureTextFieldSubrole`](https://developer.apple.com/documentation/applicationservices/kaxsecuretextfieldsubrole).
- `AXEditable` is an inherited compatibility marker already relied upon by
  the existing code; no claim is made that official Apple documentation
  defines it.

## Writing-ownership variants

The `*_ownership_*.json` files are metadata-only ancestor chains for the
browser ownership guard. Each file holds a `focus` array (the focused node
first, then its parents) and an optional `fallback` array for the element
selected when the focus is a wrapper. Nodes carry a `role` and the DOM
`classes` that Chromium exposes through `AXDOMClassList`; there is no text,
value, selection or sibling data.

- `chrome_ownership_marked.json` / `chrome_ownership_unmarked.json` — the
  same Chrome-style tree with and without the exact
  `gloss-extension-owned` class token.
- `dia_ownership_marked.json` / `dia_ownership_unmarked.json` — the same
  pair for a Dia-style contenteditable host.
- `ownership_nested_ancestor.json` — the marker on an ancestor of the
  focused node.
- `ownership_fallback_wrapper.json` — an unmarked focused wrapper and a
  marked selected fallback field.
- `ownership_secure_marked.json` / `ownership_secure_unmarked.json` — a
  secure field with and without the marker; the secure check still runs
  first.
- `ownership_focused_window_only.json` — a marked focused window root, matching
  the `AXFocusedUIElement`-else-`AXFocusedWindow` root selection of `read_focus`.
- `ownership_native_unmarked.json` — an ordinary native text area with no
  DOM class list; the walk stops at the window.

`AXDOMClassList` is an array of strings per Apple SDK `AXWebConstants.h`
(lines 96-97); Chromium's `AXPlatformNodeCocoa` builds it from the DOM
`className` attribute, split on whitespace. The marker is compared by exact
token equality and the walk stops at `AXWebArea`, `AXDocument`, `AXWindow`
and `AXApplication`.
