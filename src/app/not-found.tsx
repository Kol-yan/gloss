import type { Metadata } from "next";
import Link from "next/link";
import { EmptyState } from "@/components/empty-state";
import { buttonClasses } from "@/components/ui/button";

export const metadata: Metadata = { title: "Page not found" };

export default function NotFound() {
  return (
    <EmptyState
      eyebrow="Page not found"
      title="There is nothing here."
      action={
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Link href="/" className={buttonClasses("primary")}>Go to the start page</Link>
          <Link href="/install" className={buttonClasses("quiet")}>Downloads</Link>
        </div>
      }
    >
      The address may be wrong, or the page has moved.
    </EmptyState>
  );
}
