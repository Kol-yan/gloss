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

  function visibleBox({ element, kind }) {
    const box = element.getBoundingClientRect();
    if (box.width === 0 || box.height === 0 || box.bottom < 0 || box.top > window.innerHeight) return null;
    const style = getComputedStyle(element);
    if (style.visibility === "hidden" || style.display === "none") return null;
    const input = kind === "input" ? inputFrame(element, style, box) : null;
    const scaleX = input?.scale ?? (box.width / (element.offsetWidth || box.width) || 1);
    const scaleY = box.height / (element.offsetHeight || box.height) || 1;
    const area = {
      box,
      style,
      scaleX,
      scaleY,
      left: input?.left ?? box.left + element.clientLeft * scaleX,
      top: box.top + element.clientTop * scaleY,
      right: input?.right ?? box.left + (element.clientLeft + element.clientWidth) * scaleX,
      bottom: box.top + (element.clientTop + element.clientHeight) * scaleY,
    };
    area.contentLeft = input?.mirrorLeft ?? area.left;
    area.contentTop = area.top;
    area.inputWidth = input?.width;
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

  // Some browsers include the inline padding in input.clientLeft and exclude
  // it from clientWidth. Use CSS edges for both the mirror origin (padding
  // box) and the native text clip (content box) before clipping to ancestors.
  function inputFrame(element, style, box) {
    const borderLeft = parseFloat(style.borderLeftWidth) || 0;
    const borderRight = parseFloat(style.borderRightWidth) || 0;
    const padLeft = parseFloat(style.paddingLeft) || 0;
    const padRight = parseFloat(style.paddingRight) || 0;
    const insets = borderLeft + borderRight + padLeft + padRight;
    const width = parseFloat(style.width);
    const borderBox = style.boxSizing === "content-box"
      ? width + insets
      : width;
    // Computed width preserves the fractional layout size under transforms.
    const layoutWidth = borderBox > 0 ? borderBox : element.offsetWidth || box.width;
    const scale = box.width / layoutWidth;
    return {
      scale,
      mirrorLeft: box.left + borderLeft * scale,
      left: box.left + (borderLeft + padLeft) * scale,
      right: box.right - (borderRight + padRight) * scale,
      width: Math.max(0, layoutWidth - insets),
    };
  }

  // Where the words stand inside a field, by field. A page that moves, scrolls
  // or changes around the field does not change it.
  let layouts = new WeakMap();
  let fontsWatched = false;

  // A font that arrives late moves the words without any other sign.
  function watchFonts() {
    if (fontsWatched) return;
    fontsWatched = true;
    document.fonts?.addEventListener?.("loadingdone", () => { layouts = new WeakMap(); });
  }

  function measureField(field, snapshot, ranges, area) {
    const element = field.element;
    if (element.value !== snapshot.rawText) return ranges.map(() => []);
    const style = {};
    for (const name of COPIED_STYLES) style[name] = area.style[name];
    style.boxSizing = "content-box";
    const width = area.inputWidth
      ?? element.clientWidth - parseFloat(area.style.paddingLeft) - parseFloat(area.style.paddingRight);
    style.width = `${width}px`;
    if (field.kind === "input") {
      const inner = element.clientHeight - parseFloat(area.style.paddingTop) - parseFloat(area.style.paddingBottom);
      style.whiteSpace = "pre";
      style.lineHeight = `${Math.max(inner, 0)}px`;
    } else {
      style.whiteSpace = element.wrap === "off" || area.style.whiteSpace === "pre" ? "pre" : "pre-wrap";
      style.overflowWrap = area.style.overflowWrap === "normal" ? "break-word" : area.style.overflowWrap;
      style.wordBreak = area.style.wordBreak === "normal" ? "break-word" : area.style.wordBreak;
    }

    watchFonts();
    const look = `${window.devicePixelRatio}|${Object.values(style).join("|")}`;
    let layout = layouts.get(element);
    if (layout?.text !== snapshot.text || layout.look !== look) layouts.set(element, layout = { text: snapshot.text, look, places: new Map() });
    const placeOf = ({ start, end }) => layout.places.get(`${start}:${end}`);
    const unknown = ranges.filter((range) => !placeOf(range));
    if (unknown.length) layOut(style, snapshot.text, unknown, layout.places);

    const viewport = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
    const { scrollLeft, scrollTop } = element;
    return ranges.map((range) => {
      const result = [];
      for (const place of placeOf(range)) {
        const fieldRect = clip({
          left: area.contentLeft + (place.left - scrollLeft) * area.scaleX,
          top: area.contentTop + (place.top - scrollTop) * area.scaleY,
          width: place.width * area.scaleX,
          height: place.height * area.scaleY,
        }, area);
        const shown = fieldRect && clip(fieldRect, viewport);
        // A fully hidden positive range yields no line: no 6px phantom at the
        // clip edge. Collapsed insertion markers keep their marker path.
        if (shown && (shown.width > 0 || range.end === range.start)) result.push(shown);
      }
      return result;
    });
  }

  // Lays the text out once for all ranges. A marker without width gets a
  // character of its own, which moves the text, so it has its own layout.
  function layOut(style, text, ranges, places) {
    const mirror = globalThis.glossUi.mirrorElement();
    for (const [name, value] of Object.entries(style)) mirror.style[name] = value;
    const remember = ({ start, end }, rects) => {
      const origin = mirror.getBoundingClientRect();
      places.set(`${start}:${end}`, [...rects].map(({ left, top, width, height }) => ({
        left: left - origin.left + mirror.scrollLeft, top: top - origin.top + mirror.scrollTop, width, height,
      })));
    };
    const laidOut = document.createTextNode(text);
    mirror.replaceChildren(laidOut);
    for (const range of ranges) {
      if (range.end <= range.start) continue;
      const words = document.createRange();
      words.setStart(laidOut, range.start);
      words.setEnd(laidOut, range.end);
      remember(range, words.getClientRects());
    }
    for (const range of ranges) {
      if (range.end > range.start) continue;
      const marker = document.createElement("span");
      marker.textContent = "⁠";
      mirror.replaceChildren(text.slice(0, range.start), marker, text.slice(range.end));
      remember(range, marker.getClientRects());
    }
    mirror.replaceChildren();
  }

  function editableBoxes(field, snapshot, range) {
    const start = snapshot.map.normalizedToRaw[range.start];
    const end = snapshot.map.normalizedToRaw[range.end];
    if (!Number.isInteger(start) || !Number.isInteger(end)) return [];
    const domRange = field.adapter.rangeFor(field.element, snapshot, start, end, { allowGaps: true });
    if (!domRange) return [];
    return domRange.collapsed ? [domRange.getBoundingClientRect()] : [...domRange.getClientRects()];
  }

  function shownBoxes(boxes, area, collapsed) {
    const viewport = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
    const result = [];
    for (const box of boxes) {
      const fieldRect = clip({ left: box.left, top: box.top, width: box.width, height: box.height }, area);
      const shown = fieldRect && clip(fieldRect, viewport);
      if (shown && (shown.width > 0 || collapsed)) result.push(shown);
    }
    return result;
  }

  // A long text has far more findings than the screen shows. While the page only
  // moves, one that stood well outside keeps its place in the text: it is
  // measured again once it comes near, or once anything else changed.
  const NEAR = 300;
  const farPlaces = new WeakMap();

  function measureEditables(field, snapshot, ranges, area, moved) {
    const { element } = field;
    const origin = area.box.top - element.scrollTop * area.scaleY;
    const look = [snapshot.version, area.box.width, area.box.height, element.scrollHeight, window.innerWidth, window.devicePixelRatio].join("|");
    let far = farPlaces.get(element);
    if (moved === undefined) far = { places: new Map() };
    else if (!moved || far?.look !== look || far.rawText !== snapshot.rawText) farPlaces.set(element, far = { look, rawText: snapshot.rawText, places: new Map() });
    return ranges.map((range) => {
      if (!validRange(range, snapshot)) return [];
      const key = `${range.start}:${range.end}`;
      const place = far.places.get(key);
      if (place && (origin + place.bottom < area.top - NEAR || origin + place.top > area.bottom + NEAR)) return [];
      const boxes = editableBoxes(field, snapshot, range);
      if (boxes.length) {
        far.places.set(key, {
          top: Math.min(...boxes.map((box) => box.top)) - origin, bottom: Math.max(...boxes.map((box) => box.bottom)) - origin,
        });
      }
      return shownBoxes(boxes, area, range.end === range.start);
    });
  }

  function validRange(range, snapshot) {
    return Number.isInteger(range?.start) && Number.isInteger(range?.end)
      && range.start >= 0 && range.end >= range.start && range.end <= snapshot.text.length;
  }

  // The rectangles of each range. The field is read and its place on the page
  // found once, however many ranges there are.
  // `moved`: whether the page only scrolled or changed around the field since the
  // last time. Without it every range is measured and nothing is kept.
  function measureAll(field, snapshot, ranges, moved = undefined) {
    const none = ranges.map(() => []);
    if (!ranges.length || !field?.element?.isConnected || !snapshot || snapshot.element !== field.element) return none;
    const current = globalThis.glossFields.snapshot(field);
    if (!current || current.rawText !== snapshot.rawText || current.version !== snapshot.version) return none;
    const area = visibleBox(field);
    if (!area) return none;
    if (field.kind === "editable") {
      // The same text can stand in new nodes: an editor draws itself again.
      return measureEditables(field, current, ranges, area, moved);
    }
    const valid = ranges.filter((range) => validRange(range, snapshot));
    const measured = new Map(measureField(field, snapshot, valid, area).map((rects, index) => [valid[index], rects]));
    return ranges.map((range) => measured.get(range) ?? []);
  }

  const measure = (field, snapshot, range) => measureAll(field, snapshot, [range])[0];

  globalThis.glossGeometry = Object.freeze({ measure, measureAll });
})();
