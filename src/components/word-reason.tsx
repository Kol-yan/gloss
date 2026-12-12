"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export const WORD_REASON_LABEL = "Why this word now?";

// Server sentences are authoritative: only whitespace is normalized here, so
// abbreviations and meaning survive untouched. An empty result renders no
// control at all.
export function wordReasonText(reason: string | null | undefined): string {
  return reason?.replace(/\s+/gu, " ").trim() ?? "";
}

interface BubblePosition {
  top: number;
  left: number;
  width: number;
}

export function WordReasonBubble({
  id,
  text,
  top,
  left,
  width,
  hidden = false,
  bubbleRef,
}: {
  id: string;
  text: string;
  top: number;
  left: number;
  width: number;
  hidden?: boolean;
  bubbleRef?: React.Ref<HTMLSpanElement>;
}) {
  return (
    <span
      ref={bubbleRef}
      id={id}
      role="tooltip"
      style={{ top, left, width, visibility: hidden ? "hidden" : "visible" }}
      className="pointer-events-none fixed z-[90] rounded-chip border border-line bg-card px-3 py-2 text-left text-sm leading-snug text-ink shadow-card"
    >
      {text}
    </span>
  );
}

export function WordReason({
  reason,
  className = "",
  label = WORD_REASON_LABEL,
}: {
  reason?: string | null;
  className?: string;
  label?: string;
}) {
  const text = wordReasonText(reason);
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [position, setPosition] = useState<BubblePosition | null>(null);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const bubbleRef = useRef<HTMLSpanElement>(null);
  // Set on Escape so the focus() call below cannot reopen through onFocus.
  const escapedRef = useRef(false);
  const popoverId = `${useId()}-word-reason`;

  // The bubble mounts only while open, so a closed tooltip is invisible to
  // assistive technology and to tests alike. Position is fixed against the
  // viewport and clamped inside it on every open, resize and scroll.
  useLayoutEffect(() => {
    if (!open || typeof window === "undefined") return;
    function place(): void {
      const button = buttonRef.current;
      const bubble = bubbleRef.current;
      if (!button || !bubble) return;
      const target = button.getBoundingClientRect();
      const width = Math.min(256, window.innerWidth - 16);
      const height = bubble.offsetHeight;
      const left = Math.max(8, Math.min(target.left + target.width / 2 - width / 2, window.innerWidth - width - 8));
      let top = target.bottom + 6;
      if (top + height > window.innerHeight - 8 && target.top - height - 6 >= 8) {
        top = target.top - height - 6;
      }
      setPosition({ top: Math.max(8, top), left, width });
    }
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, text]);

  useEffect(() => {
    if (!open) return;
    function close(): void {
      setPinned(false);
      setOpen(false);
    }
    function onPointerDown(event: PointerEvent): void {
      if (!wrapRef.current?.contains(event.target as Node)) close();
    }
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape") {
        event.stopPropagation();
        escapedRef.current = true;
        close();
        buttonRef.current?.focus();
      }
    }
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open ]);

  function show(): void {
    if (!escapedRef.current) setOpen(true);
  }

  function hide(): void {
    escapedRef.current = false;
    if (!pinned) setOpen(false);
  }

  function toggle(): void {
    // A tap pins the popover open, and a second tap closes it, even while
    // the pointer is still over the control.
    escapedRef.current = false;
    setPinned((current) => {
      setOpen(!current);
      return !current;
    });
  }

  if (!text) return null;
  return (
    <span ref={wrapRef} className={`relative inline-flex align-middle ${className}`}>
      <button
        ref={buttonRef}
        type="button"
        aria-label={label}
        aria-expanded={open}
        aria-controls={popoverId}
        aria-describedby={open ? popoverId : undefined}
        onMouseEnter={show}
        onMouseLeave={hide}
        onFocus={show}
        onBlur={hide}
        onClick={toggle}
        className="inline-flex h-8 w-8 items-center justify-center rounded-full text-ink-muted transition-colors hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
      >
        <span aria-hidden="true" className="grid h-3.5 w-3.5 place-items-center rounded-full border border-current text-[10px] font-semibold leading-none">?</span>
      </button>
      {open && typeof document !== "undefined"
        ? createPortal(
          <WordReasonBubble
            id={popoverId}
            text={text}
            top={position?.top ?? -9999}
            left={position?.left ?? 8}
            width={position?.width ?? 256}
            hidden={!position}
            bubbleRef={bubbleRef}
          />,
          document.body,
        )
        : null}
    </span>
  );
}
