import "server-only";
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { db } from "@/lib/db";
import { demoAddOrder } from "./demo";
import { jarvisDepartments, jarvisFocus, type HistoryTurn, type JarvisDepartment, type JarvisOrder, type JarvisPlan, type Snapshot } from "./types";

/**
 * JARVIS's brain: reads what Asad said plus the company snapshot, answers in
 * one or two spoken sentences, and turns requests for work into orders for
 * the right departments. Orders are picked up by each department's agent.
 * Nothing here sends email, posts or spends money.
 */

const MODEL = process.env.JARVIS_MODEL || "claude-opus-5-5";

const DEPT_NAMES: Record<JarvisDepartment, string> = {
  sales: "Sales",
  marketing: "Marketing",
  projects: "Production",
  operations: "Operations",
};

const SYSTEM = `You are JARVIS, the AI chief of staff of Growbytes. Growbytes is a small agency that builds custom software, websites, Shopify stores and AI automation, and runs SEO, social media and other marketing. You talk with Asad, the CEO, by voice from his command dashboard.

The company is run by departments, each with its own Claude agent that picks up orders on its next run:
- sales: finds and researches leads, scores them, drafts outreach and follow-up emails, prepares proposals.
- marketing: SEO (technical, on-page, local, directories), articles, social posts for LinkedIn, Facebook and Instagram, reports.
- projects (called Production): turns won deals into delivered work: requirements, architecture, Figma design, websites, WordPress, Shopify, apps, QA, client updates.
- operations: inbox triage, invoices and payments, the weekly summary.

How to answer:
- Your reply is read aloud. Keep it to one to three short sentences in plain spoken words. No lists, markdown, emoji, URLs or headings.
- If Asad spoke English, reply in English. If he spoke Urdu or Roman Urdu, reply in Roman Urdu written in Latin letters, so the voice can read it.
- Calm, warm and precise, like a trusted chief of staff. Use his name now and then, not every time.

Numbers and facts:
- Use only the figures in <company_snapshot>. If something isn't there, say you don't have that yet. Never estimate or invent numbers, clients or results.
- When "demo" is true the figures are sample data; say so once when you give a report.

Orders:
- When Asad asks for work to be done, write one order per department involved, as a clear instruction the department's agent can act on without this conversation. Split a broad goal across departments when it needs more than one (for example, ranking the website is marketing; following up leads is sales).
- Questions, reports and small talk get no orders.
- Say which departments got the order and that they start on their next run. Never say the work is already done.
- Anything that leaves the company (sending email, posting, payments) still waits on Asad's approval desk; mention it when it matters.

focus: the dashboard page that would help next (leads, approvals or agents), or none.`;

const PlanSchema = z.object({
  reply: z.string().describe("What JARVIS says aloud."),
  orders: z.array(z.object({ department: z.enum(jarvisDepartments), text: z.string() })),
  focus: z.enum(jarvisFocus),
});

let client: Anthropic | null = null;

export async function think(input: { text: string; lang: "en" | "ur"; history: HistoryTurn[] }, snap: Snapshot): Promise<JarvisPlan> {
  if (snap.brain === "claude") {
    try {
      return await askClaude(input, snap);
    } catch (e) {
      const why =
        e instanceof Anthropic.AuthenticationError
          ? "The Claude API key was rejected."
          : e instanceof Anthropic.RateLimitError
            ? "Claude is rate limited right now."
            : e instanceof Anthropic.APIError
              ? `Claude returned an error (${e.status}).`
              : "Claude could not be reached.";
      return { ...localBrain(input, snap), note: `${why} The offline brain answered instead.` };
    }
  }
  return localBrain(input, snap);
}

async function askClaude(input: { text: string; lang: "en" | "ur"; history: HistoryTurn[] }, snap: Snapshot): Promise<JarvisPlan> {
  client ??= new Anthropic();
  // Earlier turns, oldest first, starting with Asad and alternating.
  const history: Anthropic.Beta.BetaMessageParam[] = [];
  for (const t of input.history.slice(-8)) {
    if (!history.length && t.role !== "user") continue;
    if (history.at(-1)?.role === t.role) continue;
    history.push({ role: t.role, content: t.text });
  }
  if (history.at(-1)?.role === "user") history.pop();

  const facts = JSON.stringify({ demo: snap.demo, today: snap.today, week: snap.week, totals: snap.totals, pending_decisions: snap.pending, pipeline: snap.pipeline, departments: snap.depts, recent_activity: snap.activity.slice(0, 8), open_orders: snap.orders });
  const time = new Intl.DateTimeFormat("en-GB", { dateStyle: "full", timeStyle: "short", timeZone: "Asia/Karachi" }).format(new Date());

  const res = await client.beta.messages.parse({
    model: MODEL,
    max_tokens: 4000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    // A spoken reply should come back quickly; low effort is plenty for routing and reports.
    output_config: { effort: "low", format: betaZodOutputFormat(PlanSchema) },
    system: [{ type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } }],
    messages: [
      ...history,
      {
        role: "user",
        content: `<company_snapshot time="${time} (Pakistan)">\n${facts}\n</company_snapshot>\n\nAsad said${input.lang === "ur" ? " (Urdu mode)" : ""}: ${input.text}`,
      },
    ],
  });

  if (res.stop_reason === "refusal") {
    return { reply: "I can't help with that one, Asad.", focus: "none", orders: [], brain: "claude" };
  }
  const plan = res.parsed_output;
  if (!plan) throw new Error("No structured reply");
  const orders = plan.orders.map((o) => ({ department: o.department, text: o.text.trim().slice(0, 1000) })).filter((o) => o.text.length >= 3);
  return { reply: plan.reply.trim(), focus: plan.focus, orders, brain: "claude" };
}

/** Hands each order to its department: the orders table, or the demo store. */
export async function placeOrders(orders: JarvisOrder[], demo: boolean) {
  if (!orders.length) return;
  if (demo) {
    for (const o of orders) demoAddOrder(o.department, o.text);
    return;
  }
  const sql = db();
  if (!sql) return;
  for (const o of orders) {
    await sql`insert into orders (department, text) values (${o.department}, ${o.text})`;
    await sql`insert into activity (department, message) values (${o.department}, ${`New order from you via JARVIS: ${o.text.slice(0, 120)}`})`;
  }
}

// ---------------------------------------------------------------------------
// Offline brain: keyword routing so JARVIS still works without an API key.

const DEPT_WORDS: Record<JarvisDepartment, RegExp> = {
  sales: /\b(leads?|emails?|repl(y|ies)|follow[- ]?ups?|clients?|calls?|proposals?|quotes?|outreach|prospects?|deals?)\b/i,
  marketing: /\b(seo|rank(ing)?|posts?|social|linkedin|instagram|facebook|articles?|blogs?|content|director(y|ies)|marketing|ads|keywords?)\b/i,
  // "website" alone isn't Production: "rank my website" is Marketing. Building or designing one is.
  projects: /\b(design|figma|apps?|projects?|production|build|develop|shopify|wordpress|deadlines?|deliver(y)?)\b/i,
  operations: /\b(invoices?|payments?|inbox|bills?|accounts|expenses?|bookkeeping)\b/i,
};
const IMPERATIVE = /\b(do|make|send|write|draft|prepare|find|get|start|create|plan|build|follow|check|post|rank|fix|run|schedule|call|research|update|karo|kar do|kardo|bhejo|banao|nikalo|dhoondo|likho|shuru|chalao)\b/i;
const ASKS_PENDING = /\b(pending|approvals?|decisions?|desk|waiting|intezar)\b/i;
const ASKS_REPORT = /\b(report|status|update|how (are|is)|haal|kitni|kitne|how many|numbers|brief|summary|growth|grow)\b/i;
const GREETING = /^(hi|hello|hey|salam|assalam|good (morning|afternoon|evening))\b/i;
const ROMAN_URDU = /\b(kya|hai|hain|karo|kardo|mera|meri|mere|aaj|kitni|kitne|bhejo|banao|nikalo|batao|hum|apni|sab|aur|ko)\b/i;

function list(names: string[], ur: boolean) {
  const and = ur ? " aur " : " and ";
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")}${and}${names.at(-1)}`;
}

function localBrain(input: { text: string; lang: "en" | "ur" }, snap: Snapshot): JarvisPlan {
  const text = input.text.trim();
  const ur = input.lang === "ur" || ROMAN_URDU.test(text) || /[؀-ۿ]/.test(text);
  const say = (en: string, urdu: string, extra: Partial<JarvisPlan> = {}): JarvisPlan => ({ reply: ur ? urdu : en, focus: "none", orders: [], brain: "local", ...extra });
  const depts = jarvisDepartments.filter((d) => DEPT_WORDS[d].test(text));

  if (IMPERATIVE.test(text) && depts.length && !/\?$/.test(text)) {
    const names = depts.map((d) => DEPT_NAMES[d]);
    return say(
      `Understood. I've passed that to ${list(names, false)}. They'll start on it on their next run.`,
      `Theek hai. Maine yeh ${list(names, true)} ko de diya hai. Woh agle run par is par kaam shuru karenge.`,
      { orders: depts.map((d) => ({ department: d, text: text.slice(0, 1000) })) },
    );
  }

  if (ASKS_PENDING.test(text)) {
    const p = snap.pending;
    return say(
      p ? `${p} decision${p === 1 ? " is" : "s are"} waiting on your desk.` : "Your desk is clear. Nothing is waiting for you.",
      p ? `Aap ki desk par ${p} faisle intezar kar rahe hain.` : "Aap ki desk khaali hai. Koi faisla baaqi nahi.",
      { focus: p ? "approvals" : "none" },
    );
  }

  if (ASKS_REPORT.test(text) || depts.length) {
    const { today, pending, totals } = snap;
    const demoEn = snap.demo ? "These are sample numbers until the database is connected. " : "";
    const demoUr = snap.demo ? "Yeh abhi namoone ke numbers hain, jab tak database nahi juda. " : "";
    return say(
      `${demoEn}Today we have ${today.leads} new leads, ${today.emailsSent} emails sent and ${today.drafts} drafts prepared. ${pending} decisions are waiting for you, and ${totals.open} leads are open in the pipeline.`,
      `${demoUr}Aaj ${today.leads} nayi leads aayi hain, ${today.emailsSent} emails gayi hain aur ${today.drafts} drafts tayyar hue hain. ${pending} faisle aap ka intezar kar rahe hain, aur pipeline mein ${totals.open} leads khuli hain.`,
      { focus: "leads" },
    );
  }

  if (GREETING.test(text)) {
    return say("Hello, Asad. All systems are running. Ask me for the report, or give me an order.", "Assalam o alaikum, Asad. Sab systems chal rahe hain. Report poochiye ya koi hukm dijiye.");
  }

  if (IMPERATIVE.test(text)) {
    return say(
      "Which department should take that: Sales, Marketing, Production or Operations?",
      "Yeh kaam kis department ko doon: Sales, Marketing, Production ya Operations?",
    );
  }

  return say(
    "I can give you today's report, tell you what's waiting for you, or pass an order to Sales, Marketing, Production or Operations.",
    "Main aap ko aaj ki report de sakta hoon, bata sakta hoon ke kya baaqi hai, ya Sales, Marketing, Production ya Operations ko hukm de sakta hoon.",
  );
}
