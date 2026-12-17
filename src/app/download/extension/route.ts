import { latestDownloadUrl } from "@/server/releases/latest";

// GitHub is read at request time; the redirect itself is never cached by browsers for long.
export async function GET() {
  const url = await latestDownloadUrl("extension");
  if (url) {
    return new Response(null, { status: 302, headers: { Location: url, "Cache-Control": "public, max-age=300" } });
  }
  return new Response(null, {
    status: 302,
    headers: { Location: "/download/not-ready/extension", "Cache-Control": "no-store" },
  });
}
