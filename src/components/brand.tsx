export function BrandName() {
  return <span className="brand-word">gloss</span>;
}

// Renders a message string with the brand word in its teal, semibold style.
export function BrandedText({ text }: { text: string }) {
  return (
    <>
      {text.split(/(\bgloss\b)/).map((part, index) =>
        part === "gloss" ? <BrandName key={index} /> : part,
      )}
    </>
  );
}

export function BrandLockup() {
  return (
    <span className="brand-lockup" aria-label="gloss">
      <img className="brand-tile" src="/brand-round.svg" width={34} height={34} alt="" aria-hidden="true" />
      <span className="brand-name" aria-hidden="true">gloss</span>
    </span>
  );
}
