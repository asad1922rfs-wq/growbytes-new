/** Shapes shared by the JARVIS server code and the HUD in the browser. */

export const jarvisDepartments = ["sales", "marketing", "projects", "operations"] as const;
export type JarvisDepartment = (typeof jarvisDepartments)[number];

export const jarvisFocus = ["none", "leads", "approvals", "agents"] as const;
export type JarvisFocus = (typeof jarvisFocus)[number];

export type Brain = "claude" | "local";

export type Snapshot = {
  /** True when no database is connected and the numbers are sample data. */
  demo: boolean;
  brain: Brain;
  today: { leads: number; emailsSent: number; drafts: number };
  week: { leads: number };
  totals: { leads: number; open: number; won: number };
  pending: number;
  pipeline: Record<string, number>;
  depts: Record<JarvisDepartment, { pending: number; done7d: number; orders: number; last: string | null; lastAt: string | null }>;
  activity: { id: string; at: string; department: JarvisDepartment; message: string }[];
  orders: { id: string; at: string; department: JarvisDepartment; text: string }[];
};

export type JarvisOrder = { department: JarvisDepartment; text: string };

export type JarvisPlan = {
  reply: string;
  focus: JarvisFocus;
  orders: JarvisOrder[];
  brain: Brain;
  /** Why the offline brain answered, when Claude was expected but unavailable. */
  note?: string;
};

export type JarvisResponse = JarvisPlan & { snapshot: Snapshot };

export type HistoryTurn = { role: "user" | "assistant"; text: string };
