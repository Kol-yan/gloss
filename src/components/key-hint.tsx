"use client";

import Link from "next/link";
import { useAccess } from "@/features/api/use-access";
import { ADD_KEY_TO_KEEP_GOING, SERVER_KEY_HINT } from "@/shared/provider-key-copy";

const [BEFORE_LINK, AFTER_LINK] = ADD_KEY_TO_KEEP_GOING.split("Settings");

/** Where to add a key when cloud features are paused. With a key on the server
 * there is nothing to add here, so it only says where the keys are. */
export function KeyHint({ linkClassName = "font-semibold underline underline-offset-2" }: { linkClassName?: string }) {
  const { session } = useAccess();
  if (session?.keySource === "server") return <>{SERVER_KEY_HINT}</>;
  return <>{BEFORE_LINK}<Link href="/settings" className={linkClassName}>Settings</Link>{AFTER_LINK}</>;
}
