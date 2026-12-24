"use client";

import { useEffect, useRef, useState } from "react";

const POSTER = "/loop/gloss-hero-loop-poster.jpg";
// On a phone the whole window would shrink to unreadable text, so it gets one frame, cropped to the card.
const PHONE = "(max-width: 640px)";
const PHONE_FRAME = "/loop/gloss-hero-phone.jpg";
const LABEL = "gloss checks a sentence as it is typed, takes dictation and keeps a word you are learning";

// The stage always holds the poster, so the box never changes size and a visitor who asks for
// reduced motion, or is on a phone, sees a still frame only. The muted loop is mounted after hydration for everyone else.
export function HeroLoop() {
  const video = useRef<HTMLVideoElement>(null);
  const [motion, setMotion] = useState(false);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    const queries = [window.matchMedia("(prefers-reduced-motion: reduce)"), window.matchMedia(PHONE)];
    const sync = () => setMotion(!queries.some((query) => query.matches));
    sync();
    for (const query of queries) query.addEventListener("change", sync);
    return () => {
      for (const query of queries) query.removeEventListener("change", sync);
    };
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
        <picture>
          <source media={PHONE} srcSet={PHONE_FRAME} width={1040} height={780} />
          <img src={POSTER} alt="" width={1280} height={800} fetchPriority="high" decoding="async" />
        </picture>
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
