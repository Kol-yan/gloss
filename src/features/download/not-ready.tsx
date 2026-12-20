import Link from "next/link";
import { REPOSITORY_URL, type Product } from "@/server/releases/latest";

const LINK = "font-semibold text-accent-strong underline underline-offset-3";

const COPY: Record<Product, { title: string; readme: string }> = {
  mac: {
    title: "The Mac app is not published yet",
    readme: `${REPOSITORY_URL}/blob/main/desktop/README.md`,
  },
  extension: {
    title: "The extension is not published yet",
    readme: `${REPOSITORY_URL}#browser-extension`,
  },
};

// Shown by /download/mac and /download/extension. Each product has its own static page,
// so any other address under /download/not-ready is an ordinary 404.
export function NotReady({ product, hasRelease = false }: { product: Product; hasRelease?: boolean }) {
  const copy = COPY[product];
  return (
    <article className="mx-auto flex w-full max-w-2xl flex-col gap-4 px-4 py-8 text-base leading-relaxed text-ink sm:py-12">
      <h1 className="text-3xl font-semibold tracking-tight">{copy.title}</h1>
      <p>No downloadable preview is published yet. The verified route today is building gloss from source. <a href={copy.readme} className={LINK}>Open the build guide</a></p>
      {hasRelease ? (
        <p><a href={`${REPOSITORY_URL}/releases`} className={LINK}>Browse all releases on GitHub</a></p>
      ) : null}
      <p className="text-sm text-ink-muted"><Link href="/install" className={LINK}>Install steps</Link> · <Link href="/" className={LINK}>Back to gloss</Link></p>
    </article>
  );
}
