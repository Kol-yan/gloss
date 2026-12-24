import type { MetadataRoute } from "next";
import { connection } from "next/server";
import { resolveMetadataBase } from "@/lib/public-url";

export default async function robots(): Promise<MetadataRoute.Robots> {
  await connection();
  return {
    rules: { userAgent: "*", allow: "/" },
    sitemap: new URL("/sitemap.xml", resolveMetadataBase()).toString(),
  };
}
