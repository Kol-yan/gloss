import Link from "next/link";
import { REPOSITORY_URL, type Download, type Product } from "@/server/releases/latest";

const LINK = "font-semibold text-accent-strong underline underline-offset-3";

const COPY: Record<Product, { name: string; download: string; readme: string; note?: string }> = {
  mac: {
    name: "The Mac app",
    download: "Download the Mac app",
    readme: `${REPOSITORY_URL}/blob/main/desktop/README.md`,
    note: "The Mac app needs a Mac with Apple silicon (M1 or newer). There is no Intel build.",
  },
  extension: {
    name: "The extension",
    download: "Download the extension",
    readme: `${REPOSITORY_URL}#browser-extension`,
  },
};

const RELEASES = <a href={`${REPOSITORY_URL}/releases`} className={LINK}>Browse all releases on GitHub</a>;

// Shown when /download/mac or /download/extension has no file to give. It tells a product
// that is not published apart from GitHub not answering. Each product has its own static
// page, so any other address under /download/not-ready is an ordinary 404.
// Without a `download` the page is still asking GitHub.
export function NotReady({ product, download }: { product: Product; download?: Download }) {
  const copy = COPY[product];
  const guide = <a href={copy.readme} className={LINK}>Open the build guide</a>;
  let title = `${copy.name}: checking for a download`;
  let body = <p>Looking for the newest version on GitHub.</p>;
  if (download?.status === "none") {
    title = `${copy.name} is not published yet`;
    body = <p>There is no version to download yet. Until the first one is out, you can build gloss from source. {guide}</p>;
  } else if (download?.status === "unknown") {
    title = `${copy.name}: download not found`;
    body = <p>We could not reach GitHub to find the newest version. {RELEASES}</p>;
  } else if (download?.status === "ready") {
    title = `${copy.name} is ready to download`;
    body = <p>The newest version is {download.version}. <a href={`/download/${product}`} className={LINK}>{copy.download}</a></p>;
  }
  return (
    <article className="mx-auto flex w-full max-w-2xl flex-col gap-4 px-4 py-8 text-base leading-relaxed text-ink sm:py-12">
      <h1 className="text-3xl font-semibold tracking-tight">{title}</h1>
      {body}
      {copy.note ? <p>{copy.note}</p> : null}
      <p className="text-sm text-ink-muted"><Link href="/install" className={LINK}>Install steps</Link> · <Link href="/" className={LINK}>Back to gloss</Link></p>
    </article>
  );
}
