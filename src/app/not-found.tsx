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
      action={<Link href="/" className={buttonClasses("primary")}>Go to the start page</Link>}
    >
      The address may be wrong, or the page has moved.
    </EmptyState>
  );
}
