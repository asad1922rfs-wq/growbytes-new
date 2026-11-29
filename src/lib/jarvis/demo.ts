import "server-only";
import type { JarvisDepartment, Snapshot } from "./types";

/**
 * Sample company data for when no database is connected, so the HUD can be
 * seen and tried. Every screen that shows it carries a "Demo data" label.
 * Orders given in demo mode live in memory until the server restarts.
 */
type DemoState = Omit<Snapshot, "brain" | "demo">;

const g = globalThis as unknown as { __jarvisDemo?: DemoState };

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

function seed(): DemoState {
  return {
    today: { leads: 12, emailsSent: 41, drafts: 9 },
    week: { leads: 58 },
    totals: { leads: 214, open: 37, won: 6 },
    pending: 3,
    pipeline: { new: 12, qualified: 14, contacted: 18, proposal: 5, won: 6, lost: 9 },
    depts: {
      sales: { pending: 2, done7d: 31, orders: 0, last: "Scored 6 new leads and drafted replies", lastAt: ago(14) },
      marketing: { pending: 1, done7d: 12, orders: 0, last: "Prepared 3 LinkedIn posts for next week", lastAt: ago(52) },
      projects: { pending: 0, done7d: 4, orders: 0, last: "Updated the delivery plan for an open project", lastAt: ago(180) },
      operations: { pending: 0, done7d: 7, orders: 0, last: "Sorted this morning's inbox", lastAt: ago(240) },
    },
    activity: [
      { id: "d1", at: ago(14), department: "sales", message: "Scored 6 new leads and drafted replies" },
      { id: "d2", at: ago(31), department: "sales", message: "Follow-up drafted for a Shopify migration lead" },
      { id: "d3", at: ago(52), department: "marketing", message: "Prepared 3 LinkedIn posts for next week" },
      { id: "d4", at: ago(95), department: "marketing", message: "SEO audit finished: 14 fixes proposed" },
      { id: "d5", at: ago(180), department: "projects", message: "Updated the delivery plan for an open project" },
      { id: "d6", at: ago(240), department: "operations", message: "Sorted this morning's inbox" },
    ],
    orders: [],
  };
}

const state = () => (g.__jarvisDemo ??= seed());

export function demoSnapshot(): Omit<Snapshot, "brain"> {
  return { demo: true, ...structuredClone(state()) };
}

export function demoAddOrder(department: JarvisDepartment, text: string) {
  const s = state();
  const id = `o${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
  const at = new Date().toISOString();
  s.orders.unshift({ id, at, department, text });
  s.orders = s.orders.slice(0, 20);
  s.depts[department].orders += 1;
  s.depts[department].last = `New order from you: ${text.slice(0, 120)}`;
  s.depts[department].lastAt = at;
  s.activity.unshift({ id: `a${id}`, at, department, message: `New order from you: ${text.slice(0, 120)}` });
  s.activity = s.activity.slice(0, 30);
}
