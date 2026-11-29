import { z } from "zod";
import { isAdmin } from "@/lib/admin/auth";
import { placeOrders, think } from "@/lib/jarvis/brain";
import { getSnapshot } from "@/lib/jarvis/snapshot";
import type { JarvisResponse } from "@/lib/jarvis/types";

/**
 * JARVIS endpoint for the HUD. Owner only: the admin cookie is scoped to
 * /admin and SameSite=strict, so other sites can't call this with it.
 *   GET  -> the company snapshot
 *   POST -> { text, lang, history } -> JARVIS's reply, orders placed, fresh snapshot
 */

const unauthorized = () => Response.json({ error: "unauthorized" }, { status: 401 });

export async function GET() {
  if (!(await isAdmin())) return unauthorized();
  return Response.json(await getSnapshot());
}

const Body = z.object({
  text: z.string().trim().min(1).max(1000),
  lang: z.enum(["en", "ur"]).default("en"),
  history: z
    .array(z.object({ role: z.enum(["user", "assistant"]), text: z.string().max(2000) }))
    .max(12)
    .default([]),
});

export async function POST(request: Request) {
  if (!(await isAdmin())) return unauthorized();
  const body = Body.safeParse(await request.json().catch(() => null));
  if (!body.success) return Response.json({ error: "bad request" }, { status: 400 });

  const snap = await getSnapshot();
  const plan = await think(body.data, snap);
  await placeOrders(plan.orders, snap.demo);
  const snapshot = plan.orders.length ? await getSnapshot() : snap;
  return Response.json({ ...plan, snapshot } satisfies JarvisResponse);
}
