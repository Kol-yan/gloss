"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { isPublicPath } from "@/lib/public-paths";
import { BrandLockup } from "./brand";
import { buttonClasses } from "./ui/button";

const NAV = [
  { href: "/editor", label: "Editor" },
  { href: "/practice", label: "Practice" },
  { href: "/expressions", label: "My words" },
] as const;

export function AppHeader() {
  const pathname = usePathname();

  if (pathname === "/" || pathname === "/onboarding") return null;

  // Public pages stay clear of the demo: the lockup is the only link in their header.
  if (isPublicPath(pathname)) {
    return (
      <header className="relative z-40 shrink-0 border-b border-line bg-paper/90 backdrop-blur">
        <div className="mx-auto flex min-h-13 w-full max-w-6xl items-center px-4">
          <Link href="/" className="text-lg font-bold tracking-tight text-ink" aria-label="gloss, home">
            <BrandLockup />
          </Link>
        </div>
      </header>
    );
  }

  if (pathname === "/practice") {
    return (
      <div className="fixed right-4 top-3 z-50">
        <Link href="/settings" className={buttonClasses("quiet", "sm")}>Settings</Link>
      </div>
    );
  }

  return (
    <header className="relative z-40 shrink-0 border-b border-line bg-paper/90 backdrop-blur">
      <div className="mx-auto flex min-h-13 w-full max-w-6xl items-center justify-between gap-1 px-4 max-[26rem]:px-3 max-[24.25rem]:gap-0 max-[24.25rem]:px-2">
        {/* One line at every width: where the word does not fit, the round mark stands for it. */}
        <Link href="/" className="shrink-0 text-lg font-bold tracking-tight text-ink max-[26rem]:[&_.brand-name]:hidden" aria-label="gloss, home">
          <BrandLockup />
        </Link>
        <nav aria-label="Main">
          <ul className="flex items-center gap-0.5 text-sm font-semibold max-[24.25rem]:gap-0 max-[24.25rem]:text-[13px]">
            {NAV.map((item) => {
              const active = pathname.startsWith(item.href) || (item.href === "/expressions" && pathname === "/words");
              return (
                <li key={item.href}>
                  <Link
                    href={item.href}
                    aria-current={active ? "page" : undefined}
                    className={
                      "relative block whitespace-nowrap rounded-full px-1.5 py-2 transition-colors duration-150 max-[24.25rem]:px-1 sm:px-2.5 " +
                      (active
                        ? "text-ink after:absolute after:inset-x-1.5 max-[24.25rem]:after:inset-x-1 sm:after:inset-x-2.5 after:bottom-0.5 after:h-0.5 after:rounded-full after:bg-accent"
                        : "text-ink-muted hover:bg-accent-soft hover:text-ink")
                    }
                  >
                    {item.label}
                  </Link>
                </li>
              );
            })}
          </ul>
        </nav>
        <Link
          href="/settings"
          aria-current={pathname === "/settings" ? "page" : undefined}
          className={buttonClasses("quiet", "sm", "max-[24.25rem]:px-1.5! max-[24.25rem]:text-[13px]!")}
        >
          Settings
        </Link>
      </div>
    </header>
  );
}
