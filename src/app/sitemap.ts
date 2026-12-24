import type { MetadataRoute } from "next";
import { connection } from "next/server";
import { resolveMetadataBase } from "@/lib/public-url";

const PAGES = ["/", "/install", "/privacy"] as const;

// Read at request time: a self-hosted copy lists its own address, not the one from the build.
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  await connection();
  const base = resolveMetadataBase();
  return PAGES.map((page) => ({ url: new URL(page, base).toString() }));
}
