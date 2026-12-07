// Viewport geometry for writing ranges. Text fields use an isolated mirror;
// rich text fields use a fresh DOM Range from their adapter snapshot.
(() => {
  const COPIED_STYLES = [
    "direction", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
    "fontStyle", "fontVariant", "fontWeight", "fontStretch", "fontSize", "fontFamily",
    "fontFeatureSettings", "fontKerning", "fontVariantLigatures", "lineHeight", "letterSpacing",
    "wordSpacing", "textTransform", "textIndent", "textAlign", "tabSize", "wordBreak",
    "overflowWrap", "hyphens",
  ];

  function visibleBox(element) {
    const box = element.getBoundingClientRect();
    if (box.width === 0 || box.height === 0 || box.bottom < 0 || box.top > window.innerHeight) return null;
    const style = getComputedStyle(element);
    if (style.visibility === "hidden" || style.display === "none") return null;
    const scaleX = box.width / (element.offsetWidth || box.width) || 1;
    const scaleY = box.height / (element.offsetHeight || box.height) || 1;
    const area = {
      box,
      style,
      scaleX,
      scaleY,
      left: box.left + element.clientLeft * scaleX,
      top: box.top + element.clientTop * scaleY,
      right: box.left + (element.clientLeft + element.clientWidth) * scaleX,
      bottom: box.top + (element.clientTop + element.clientHeight) * scaleY,
    };
    area.contentLeft = area.left;
    area.contentTop = area.top;
    let ancestor = element.parentElement ?? element.getRootNode?.().host ?? null;
    while (ancestor && ancestor !== document.documentElement) {
      const parentStyle = getComputedStyle(ancestor);
      if (parentStyle.overflowX !== "visible" || parentStyle.overflowY !== "visible") {
        const parentBox = ancestor.getBoundingClientRect();
        const parentScaleX = parentBox.width / (ancestor.offsetWidth || parentBox.width) || 1;
        const parentScaleY = parentBox.height / (ancestor.offsetHeight || parentBox.height) || 1;
        const left = parentBox.left + ancestor.clientLeft * parentScaleX;
        const top = parentBox.top + ancestor.clientTop * parentScaleY;
        const right = left + ancestor.clientWidth * parentScaleX;
        const bottom = top + ancestor.clientHeight * parentScaleY;
        if (parentStyle.overflowX !== "visible") {
          area.left = Math.max(area.left, left);
          area.right = Math.min(area.right, right);
        }
        if (parentStyle.overflowY !== "visible") {
          area.top = Math.max(area.top, top);
          area.bottom = Math.min(area.bottom, bottom);
        }
      }
      ancestor = ancestor.parentElement ?? ancestor.getRootNode?.().host ?? null;
    }
    area.left = Math.max(area.left, 0);
    area.top = Math.max(area.top, 0);
    area.right = Math.min(area.right, window.innerWidth);
    area.bottom = Math.min(area.bottom, window.innerHeight);
    return area.right <= area.left || area.bottom <= area.top ? null : area;
  }

  function clip(rect, area) {
    const left = Math.max(rect.left, area.left);
    const right = Math.min(rect.left + rect.width, area.right);
    const top = Math.max(rect.top, area.top);
    const bottom = Math.min(rect.top + rect.height, area.bottom);
    if (bottom < top || right < left) return null;
    return { left, top, width: right - left, height: bottom - top, right, bottom };
  }

  function measureField(field, snapshot, range, area) {
    const element = field.element;
    if (element.value !== snapshot.rawText) return [];
    if (field.kind === "input") {
      // Clip to the true native paint viewport (content box): input glyphs
      // disappear under the padding edge when scrolled. contentLeft/contentTop
      // stay the mirror coordinate origin. Derive from the preserved origin
      // and intersect with the existing clip: visibleBox may already have
      // narrowed area to an ancestor or the viewport, which must not be
      // inset a second time.
      const padL = parseFloat(area.style.paddingLeft) * area.scaleX;
      const padR = parseFloat(area.style.paddingRight) * area.scaleX;
      area = {
        ...area,
        left: Math.max(area.left, area.contentLeft + padL),
        right: Math.min(area.right, area.contentLeft + element.clientWidth * area.scaleX - padR),
      };
    }
    const mirror = globalThis.glossUi.mirrorElement();
    for (const name of COPIED_STYLES) mirror.style[name] = area.style[name];
    mirror.style.boxSizing = "content-box";
    mirror.style.width = `${element.clientWidth - parseFloat(area.style.paddingLeft) - parseFloat(area.style.paddingRight)}px`;
    if (field.kind === "input") {
      const inner = element.clientHeight - parseFloat(area.style.paddingTop) - parseFloat(area.style.paddingBottom);
      mirror.style.whiteSpace = "pre";
      mirror.style.lineHeight = `${Math.max(inner, 0)}px`;
    } else {
      mirror.style.whiteSpace = element.wrap === "off" || area.style.whiteSpace === "pre" ? "pre" : "pre-wrap";
      mirror.style.overflowWrap = area.style.overflowWrap === "normal" ? "break-word" : area.style.overflowWrap;
      mirror.style.wordBreak = area.style.wordBreak === "normal" ? "break-word" : area.style.wordBreak;
    }

    const span = document.createElement("span");
    span.textContent = range.end > range.start ? snapshot.text.slice(range.start, range.end) : "⁠";
    mirror.append(snapshot.text.slice(0, range.start), span, snapshot.text.slice(range.end));
    const origin = mirror.getBoundingClientRect();
    const viewport = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
    const result = [];
    for (const rect of span.getClientRects()) {
      const fieldRect = clip({
        left: area.contentLeft + (rect.left - origin.left + mirror.scrollLeft - element.scrollLeft) * area.scaleX,
        top: area.contentTop + (rect.top - origin.top + mirror.scrollTop - element.scrollTop) * area.scaleY,
        width: rect.width * area.scaleX,
        height: rect.height * area.scaleY,
      }, area);
      const shown = fieldRect && clip(fieldRect, viewport);
      // A fully hidden positive range yields no line: no 6px phantom at the
      // clip edge. Collapsed insertion markers keep their marker path.
      if (shown && (shown.width > 0 || range.end === range.start)) result.push(shown);
    }
    mirror.replaceChildren();
    return result;
  }

  function measureEditable(field, snapshot, range, area) {
    const start = snapshot.map.normalizedToRaw[range.start];
    const end = snapshot.map.normalizedToRaw[range.end];
    if (!Number.isInteger(start) || !Number.isInteger(end)) return [];
    const domRange = field.adapter.rangeFor(field.element, snapshot, start, end, { allowGaps: true });
    if (!domRange) return [];
    const viewport = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
    const boxes = domRange.collapsed ? [domRange.getBoundingClientRect()] : domRange.getClientRects();
    const result = [];
    for (const box of boxes) {
      const fieldRect = clip({ left: box.left, top: box.top, width: box.width, height: box.height }, area);
      const shown = fieldRect && clip(fieldRect, viewport);
      if (shown && (shown.width > 0 || domRange.collapsed)) result.push(shown);
    }
    return result;
  }

  function measure(field, snapshot, range) {
    if (!field?.element?.isConnected || !snapshot || snapshot.element !== field.element
      || !Number.isInteger(range?.start) || !Number.isInteger(range?.end)
      || range.start < 0 || range.end < range.start || range.end > snapshot.text.length) return [];
    const current = globalThis.glossFields.snapshot(field);
    if (!current || current.rawText !== snapshot.rawText || current.version !== snapshot.version) return [];
    const area = visibleBox(field.element);
    if (!area) return [];
    return field.kind === "editable"
      ? measureEditable(field, snapshot, range, area)
      : measureField(field, snapshot, range, area);
  }

  globalThis.glossGeometry = Object.freeze({ measure });
})();
