import type { Metadata } from "next";
import { notFound } from "next/navigation";
import Link from "next/link";
import { isProduct, REPOSITORY_URL, type Product } from "@/server/releases/latest";

export const metadata: Metadata = {
  title: "Download",
  robots: { index: false, follow: false },
};

const LINK = "font-semibold text-accent-strong underline underline-offset-3";

const COPY: Record<Product, { title: string; build: string; readme: string }> = {
  mac: {
    title: "The Mac app download is not ready yet",
    build: "Build the app from source with the steps in the desktop README.",
    readme: `${REPOSITORY_URL}/blob/main/desktop/README.md`,
  },
  extension: {
    title: "The extension download is not ready yet",
    build: "Build the extension from source with the steps in the README.",
    readme: `${REPOSITORY_URL}#browser-extension`,
  },
};

// Reached when no release has the file yet or GitHub cannot be read right now.
export function generateStaticParams() {
  return [{ product: "mac" }, { product: "extension" }];
}

export default async function NotReadyPage({ params }: { params: Promise<{ product: string }> }) {
  const { product } = await params;
  if (!isProduct(product)) notFound();
  const copy = COPY[product];
  return (
    <article className="mx-auto flex w-full max-w-2xl flex-col gap-4 px-4 py-8 text-base leading-relaxed text-ink sm:py-12">
      <h1 className="text-3xl font-semibold tracking-tight">{copy.title}</h1>
      <p>Try again in a little while, or get it now:</p>
      <ul className="flex list-disc flex-col gap-1.5 pl-5">
        <li>{copy.build} <a href={copy.readme} className={LINK}>Open the README</a></li>
        <li><a href={`${REPOSITORY_URL}/releases`} className={LINK}>Browse all releases on GitHub</a></li>
      </ul>
      <p className="text-sm text-ink-muted"><Link href="/install" className={LINK}>Install steps</Link> · <Link href="/" className={LINK}>Back to gloss</Link></p>
    </article>
  );
}
