"use client";

import { useEffect } from "react";

// The page arrives as a stream: the browser jumps to #tools in the first copy, then that copy is
// replaced and the position can be lost. Jump again only if the page is still at its top.
export function HashScroll() {
  useEffect(() => {
    const id = window.location.hash.slice(1);
    const target = /^[a-z][\w-]*$/i.test(id) ? document.getElementById(id) : null;
    if (target && !document.getElementById("content")?.scrollTop) target.scrollIntoView();
  }, []);
  return null;
}
