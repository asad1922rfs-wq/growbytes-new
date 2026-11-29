import { Suspense } from "react";
import { requireAdmin } from "@/lib/admin/auth";
import { getSnapshot } from "@/lib/jarvis/snapshot";
import { JarvisHud } from "./JarvisHud";
import "./jarvis.css";

// Live, per-request data for the owner only; no instant prefetch needed.
export const instant = false;

export const metadata = { title: "JARVIS" };

/** Checks the session at request time, then loads the first snapshot for the HUD. */
async function Hud() {
  await requireAdmin();
  const snapshot = await getSnapshot();
  return <JarvisHud initial={snapshot} />;
}

/** Full-screen JARVIS. Lives outside the (hq) group so the HQ header doesn't render. */
export default function JarvisPage() {
  return (
    <Suspense fallback={<div className="min-h-dvh bg-[#060706]" />}>
      <Hud />
    </Suspense>
  );
}
