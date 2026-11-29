import "server-only";
import { db } from "@/lib/db";
import { getOverview, listActivity, listOrders } from "@/lib/admin/data";
import { demoSnapshot } from "./demo";
import type { Brain, Snapshot } from "./types";

/** Claude answers when an API key is set; otherwise a simple offline brain does. */
export const brainKind = (): Brain => (process.env.ANTHROPIC_API_KEY ? "claude" : "local");

/**
 * Everything JARVIS can report on, in one object. Real numbers from the
 * database when it is connected, labelled sample data when it isn't.
 * Callers must have checked the admin session (getOverview re-checks it).
 */
export async function getSnapshot(): Promise<Snapshot> {
  const sql = db();
  if (!sql) return { ...demoSnapshot(), brain: brainKind() };

  const [o, activity, orders, today] = await Promise.all([
    getOverview(),
    listActivity(12),
    listOrders("open", 8),
    // "Today" runs from midnight in Pakistan, where the owner works.
    sql`
      with day as (select (date_trunc('day', now() at time zone 'Asia/Karachi') at time zone 'Asia/Karachi') as start)
      select
        (select count(*)::int from leads where created_at >= (select start from day)) as leads,
        (select count(*)::int from actions where kind = 'email_reply' and status = 'done' and decided_at >= (select start from day)) as "emailsSent",
        (select count(*)::int from actions where created_at >= (select start from day)) as drafts`.then((rows) => rows as Snapshot["today"][]),
  ]);

  return {
    demo: false,
    brain: brainKind(),
    today: today[0] ?? { leads: 0, emailsSent: 0, drafts: 0 },
    week: { leads: o.leads.thisWeek },
    totals: { leads: o.leads.total, open: o.leads.open, won: o.leads.won },
    pending: o.pending,
    pipeline: o.pipeline,
    depts: o.byDept,
    activity: activity.map((a) => ({ id: String(a.id), at: new Date(a.created_at).toISOString(), department: a.department, message: a.message })),
    orders: orders.map((r) => ({ id: r.id, at: new Date(r.created_at).toISOString(), department: r.department, text: r.text })),
  };
}
