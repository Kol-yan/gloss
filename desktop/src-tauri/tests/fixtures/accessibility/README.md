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
