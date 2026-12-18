"use client";

import { useEffect, useRef, useState } from "react";

const POSTER = "/loop/gloss-hero-loop-poster.jpg";
const LABEL = "gloss checks a sentence as it is typed, takes dictation and keeps a word you are learning";

// The stage always holds the poster, so the box never changes size and a visitor who asks for
// reduced motion sees the poster only. The muted loop is mounted after hydration for everyone else.
export function HeroLoop() {
  const video = useRef<HTMLVideoElement>(null);
  const [motion, setMotion] = useState(false);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => setMotion(!query.matches);
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);

  function toggle() {
    const node = video.current;
    if (!node) return;
    if (node.paused) {
      void node.play();
      setPaused(false);
    } else {
      node.pause();
      setPaused(true);
    }
  }

  return (
    <div className="landing-stage-wrap">
      <div className="landing-stage" role="img" aria-label={LABEL}>
        {/* eslint-disable-next-line @next/next/no-img-element -- the poster is a fixed local frame sized by the stage */}
        <img src={POSTER} alt="" width={1280} height={800} fetchPriority="high" decoding="async" />
        {motion ? (
          <video ref={video} autoPlay muted loop playsInline preload="auto" poster={POSTER} aria-hidden="true">
            <source src="/loop/gloss-hero-loop.webm" type="video/webm" />
            <source src="/loop/gloss-hero-loop.mp4" type="video/mp4" />
          </video>
        ) : null}
        {motion ? (
          <button type="button" className="landing-stage-pause" onClick={toggle} aria-label={paused ? "Play the video" : "Pause the video"}>
            {paused ? <span className="landing-stage-play" aria-hidden="true" /> : <span className="landing-stage-bars" aria-hidden="true" />}
          </button>
        ) : null}
      </div>
    </div>
  );
}
