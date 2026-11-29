"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { Corona } from "../(hq)/AiCore";
import { DEPTS, timeAgo } from "../(hq)/ui";
import { jarvisDepartments, type HistoryTurn, type JarvisFocus, type JarvisOrder, type JarvisResponse, type Snapshot } from "@/lib/jarvis/types";

/**
 * The JARVIS heads-up display. It stands by with the microphone open, wakes
 * on "Hey Jarvis", hears the command, asks the JARVIS endpoint, speaks the
 * answer and keeps listening a few seconds for a follow-up.
 *
 * Speech recognition is the browser's own (Chrome sends audio to its speech
 * service); the voice is the Mac's built-in text to speech.
 */

type Mode = "off" | "standby" | "listening" | "thinking" | "speaking";
type Lang = "en" | "ur";
type Turn = { id: number; who: "you" | "jarvis"; text: string; focus?: JarvisFocus; orders?: JarvisOrder[]; note?: string };

// Minimal Web Speech API types (not in TypeScript's DOM lib).
type RecAlternative = { transcript: string };
type RecResult = { isFinal: boolean; 0: RecAlternative };
type RecEvent = { resultIndex: number; results: ArrayLike<RecResult> };
type Rec = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((e: RecEvent) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
};
type RecCtor = new () => Rec;

const WAKE = /\b(?:hey|hi|ok|okay|hello)?[\s,]*(?:jarvis|jervis|jarvas|jarwis|javis|jarviss)\b|جا?روی?س/i;
const RECOGNITION_LANG: Record<Lang, string> = { en: "en-GB", ur: "ur-PK" };

const MODE_LABEL: Record<Mode, string> = {
  off: "Microphone off",
  standby: "Standing by",
  listening: "Listening",
  thinking: "Thinking",
  speaking: "Speaking",
};

const FOCUS_LINK: Record<Exclude<JarvisFocus, "none">, { href: string; label: string }> = {
  leads: { href: "/admin/leads/", label: "Open leads" },
  approvals: { href: "/admin/approvals/", label: "Open your desk" },
  agents: { href: "/admin/agents/", label: "Open agents" },
};

function recognitionCtor(): RecCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { SpeechRecognition?: RecCtor; webkitSpeechRecognition?: RecCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

function karachiHour() {
  return Number(new Intl.DateTimeFormat("en-GB", { hour: "numeric", hour12: false, timeZone: "Asia/Karachi" }).format(new Date()));
}

function greeting() {
  const h = karachiHour();
  return h < 5 ? "Working late, Asad." : h < 12 ? "Good morning, Asad." : h < 17 ? "Good afternoon, Asad." : "Good evening, Asad.";
}

/** A British voice for English; an Indian English voice reads Roman Urdu most naturally. */
function pickVoice(lang: Lang): SpeechSynthesisVoice | null {
  const voices = window.speechSynthesis?.getVoices() ?? [];
  const by = (pred: (v: SpeechSynthesisVoice) => boolean) => voices.find(pred) ?? null;
  if (lang === "ur") {
    return by((v) => v.lang === "en-IN") ?? by((v) => v.lang.startsWith("en-GB")) ?? by((v) => v.lang.startsWith("en"));
  }
  return (
    by((v) => /daniel|arthur|google uk english male/i.test(v.name) && v.lang.startsWith("en-GB")) ??
    by((v) => v.lang.startsWith("en-GB")) ??
    by((v) => v.lang.startsWith("en"))
  );
}

/** Two rising tones, like a system coming online. */
function chime() {
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new Ctx();
    [660, 990].forEach((f, i) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = "sine";
      o.frequency.value = f;
      const t = ctx.currentTime + i * 0.11;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.18, t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
      o.connect(g).connect(ctx.destination);
      o.start(t);
      o.stop(t + 0.25);
    });
    setTimeout(() => ctx.close(), 800);
  } catch {
    // No audio output: the HUD still shows that it woke up.
  }
}

export function JarvisHud({ initial }: { initial: Snapshot }) {
  const router = useRouter();
  const [snap, setSnap] = useState(initial);
  const [mode, setModeState] = useState<Mode>("off");
  const [awake, setAwake] = useState(false);
  const [lang, setLangState] = useState<Lang>("en");
  const [voiceOn, setVoiceOn] = useState(true);
  const [heard, setHeard] = useState("");
  const [turns, setTurns] = useState<Turn[]>([]);
  const [typed, setTyped] = useState("");
  const [micIssue, setMicIssue] = useState<null | "unsupported" | "blocked">(null);
  const [now, setNow] = useState<Date | null>(null);

  const modeRef = useRef<Mode>("off");
  const langRef = useRef<Lang>("en");
  const voiceRef = useRef(true);
  const recRef = useRef<Rec | null>(null);
  const wantMic = useRef(false);
  const busy = useRef(false);
  const idle = useRef<ReturnType<typeof setTimeout> | null>(null);
  const history = useRef<HistoryTurn[]>([]);
  const turnId = useRef(0);
  const onHeardRef = useRef<(t: string, final: boolean) => void>(() => {});

  const setMode = useCallback((m: Mode) => {
    modeRef.current = m;
    setModeState(m);
  }, []);

  const clearIdle = useCallback(() => {
    if (idle.current) clearTimeout(idle.current);
    idle.current = null;
  }, []);

  const rest = useCallback(() => {
    clearIdle();
    setHeard("");
    setMode(wantMic.current ? "standby" : "off");
  }, [clearIdle, setMode]);

  /** Listen for a command; drop back to standby after a quiet spell. */
  const listen = useCallback(
    (ms: number) => {
      setMode("listening");
      clearIdle();
      idle.current = setTimeout(() => modeRef.current === "listening" && rest(), ms);
    },
    [clearIdle, rest, setMode],
  );

  const speak = useCallback(
    (text: string, then: () => void) => {
      const synth = typeof window !== "undefined" ? window.speechSynthesis : undefined;
      if (!synth || !voiceRef.current) {
        then();
        return;
      }
      synth.cancel();
      const u = new SpeechSynthesisUtterance(text);
      const v = pickVoice(langRef.current);
      if (v) u.voice = v;
      u.lang = v?.lang ?? "en-GB";
      u.rate = 1.02;
      u.pitch = 0.92;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        then();
      };
      u.onend = finish;
      u.onerror = finish;
      // Some voices never fire "end"; give up generously so the mic doesn't hear JARVIS itself.
      setTimeout(finish, 4000 + text.length * 120);
      setMode("speaking");
      synth.speak(u);
    },
    [setMode],
  );

  const addTurn = useCallback((t: Omit<Turn, "id">) => {
    turnId.current += 1;
    const id = turnId.current;
    setTurns((all) => [...all.slice(-5), { ...t, id }]);
  }, []);

  const submit = useCallback(
    async (raw: string) => {
      const text = raw.trim();
      if (!text || busy.current) return;
      busy.current = true;
      clearIdle();
      setAwake(true);
      setHeard("");
      setMode("thinking");
      addTurn({ who: "you", text });
      try {
        const res = await fetch("/admin/jarvis/api/", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text, lang: langRef.current, history: history.current.slice(-8) }),
        });
        if (res.status === 401) {
          router.push("/admin/login/");
          return;
        }
        if (!res.ok) throw new Error(String(res.status));
        const data = (await res.json()) as JarvisResponse;
        history.current = [...history.current, { role: "user" as const, text }, { role: "assistant" as const, text: data.reply }].slice(-12);
        setSnap(data.snapshot);
        addTurn({ who: "jarvis", text: data.reply, focus: data.focus, orders: data.orders, note: data.note });
        // After answering, keep listening briefly so a follow-up needs no wake word.
        speak(data.reply, () => (wantMic.current ? listen(8000) : rest()));
      } catch {
        const msg = "I couldn't reach the command system. Check that the server is running, then try again.";
        addTurn({ who: "jarvis", text: msg });
        speak(msg, rest);
      } finally {
        busy.current = false;
      }
    },
    [addTurn, clearIdle, listen, rest, router, setMode, speak],
  );

  const wake = useCallback(() => {
    chime();
    setAwake(true);
    listen(9000);
  }, [listen]);

  // What the microphone heard. Kept in a ref so the recognizer always calls the latest version.
  useEffect(() => {
    onHeardRef.current = (t, final) => {
      const m = modeRef.current;
      if (m === "off" || m === "thinking" || m === "speaking") return;
      const match = WAKE.exec(t);
      const after = (match ? t.slice(match.index + match[0].length) : t).replace(/^[\s,.!?،]+/, "");
      if (m === "standby") {
        if (!match) return;
        wake();
        if (final && after.length > 2) void submit(after);
        else setHeard(after);
        return;
      }
      setHeard(after);
      listen(9000);
      if (final && after.length > 1) void submit(after);
    };
  });

  const startMic = useCallback(() => {
    const Ctor = recognitionCtor();
    if (!Ctor) {
      setMicIssue("unsupported");
      return false;
    }
    recRef.current?.abort();
    const rec = new Ctor();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = RECOGNITION_LANG[langRef.current];
    rec.onresult = (e) => {
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        onHeardRef.current(r[0].transcript.trim(), r.isFinal);
      }
    };
    rec.onerror = (e) => {
      if (e.error === "not-allowed" || e.error === "service-not-allowed") {
        wantMic.current = false;
        setMicIssue("blocked");
        setMode("off");
      }
    };
    // Recognition stops by itself now and then; start it again while the mic is meant to be on.
    rec.onend = () => {
      if (!wantMic.current || recRef.current !== rec) return;
      rec.lang = RECOGNITION_LANG[langRef.current];
      setTimeout(() => {
        try {
          if (wantMic.current && recRef.current === rec) rec.start();
        } catch {
          // Already running.
        }
      }, 250);
    };
    try {
      rec.start();
    } catch {
      return false;
    }
    recRef.current = rec;
    wantMic.current = true;
    setMicIssue(null);
    return true;
  }, [setMode]);

  const stopMic = useCallback(() => {
    wantMic.current = false;
    recRef.current?.abort();
    recRef.current = null;
    window.speechSynthesis?.cancel();
    rest();
  }, [rest]);

  /** Click to start: unlocks the voice, opens the mic and says hello. */
  const engage = useCallback(() => {
    chime();
    setAwake(true);
    const ok = startMic();
    const hello = `${greeting()} JARVIS is online. ${snap.pending ? `${snap.pending} decision${snap.pending === 1 ? " is" : "s are"} waiting for you.` : "Your desk is clear."}`;
    addTurn({ who: "jarvis", text: hello });
    speak(hello, () => setMode(ok ? "standby" : "off"));
  }, [addTurn, setMode, snap.pending, speak, startMic]);

  const setLang = (l: Lang) => {
    langRef.current = l;
    setLangState(l);
    recRef.current?.stop(); // restarts in the new language
  };

  const toggleVoice = () => {
    voiceRef.current = !voiceRef.current;
    setVoiceOn(voiceRef.current);
    if (!voiceRef.current) window.speechSynthesis?.cancel();
  };

  // Opened by the Mac launcher (?autostart=1): open the mic straight away.
  useEffect(() => {
    const auto = new URLSearchParams(window.location.search).has("autostart");
    window.speechSynthesis?.getVoices();
    if (auto) {
      queueMicrotask(() => {
        if (startMic()) setMode("standby");
      });
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        window.speechSynthesis?.cancel();
        if (modeRef.current !== "thinking") rest();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      wantMic.current = false;
      recRef.current?.abort();
      window.speechSynthesis?.cancel();
    };
  }, [rest, setMode, startMic]);

  // Clock, and fresh numbers every 30 seconds while the window is visible.
  useEffect(() => {
    const tick = () => setNow(new Date());
    tick();
    const clock = setInterval(tick, 1000);
    const poll = setInterval(async () => {
      if (document.hidden || busy.current) return;
      try {
        const res = await fetch("/admin/jarvis/api/", { cache: "no-store" });
        if (res.ok) setSnap((await res.json()) as Snapshot);
      } catch {
        // Keep the last numbers.
      }
    }, 30_000);
    return () => {
      clearInterval(clock);
      clearInterval(poll);
    };
  }, []);

  const send = (e: React.FormEvent) => {
    e.preventDefault();
    const t = typed;
    setTyped("");
    void submit(t);
  };

  const micOn = mode !== "off";
  const maxStage = Math.max(1, ...Object.values(snap.pipeline));
  const last = turns.slice(-2); // the latest exchange; older turns stay in JARVIS's memory

  return (
    <div className={`jv ${awake ? "jv-awake" : ""}`} data-mode={mode}>
      <div className="jv-grid" aria-hidden="true" />
      <div className="jv-scan" aria-hidden="true" />

      {/* Top bar */}
      <header className="jv-top">
        <div className="flex items-center gap-4">
          <Link href="/admin/" className="jv-label hover:text-white" aria-label="Back to the command room">
            ← HQ
          </Link>
          <div>
            <p className="jv-brand">J.A.R.V.I.S.</p>
            <p className="jv-label mt-0.5">Growbytes command system</p>
          </div>
        </div>

        <div className="jv-status" role="status" aria-live="polite">
          <span className="jv-status-dot" />
          {MODE_LABEL[mode]}
          {mode === "standby" && <span className="text-[var(--hq-dim)]"> · say “Hey Jarvis”</span>}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 text-right">
          {snap.demo && <span className="jv-badge jv-badge-warn">Demo data</span>}
          <span className={`jv-badge ${snap.brain === "claude" ? "jv-badge-on" : ""}`}>{snap.brain === "claude" ? "Claude brain online" : "Offline brain"}</span>
          <div className="ml-2 hidden sm:block">
            <p className="jv-clock tabular-nums">{now ? new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone: "Asia/Karachi" }).format(now) : "--:--:--"}</p>
            <p className="jv-label">{now ? new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "Asia/Karachi" }).format(now) : ""} · Karachi</p>
          </div>
        </div>
      </header>

      <main className="jv-main">
        {/* Left: the numbers */}
        <div className="jv-side">
          <Panel title="Today" delay={80}>
            <div className="grid grid-cols-2 gap-3">
              <Stat label="New leads" value={snap.today.leads} />
              <Stat label="Emails sent" value={snap.today.emailsSent} />
              <Stat label="Drafts prepared" value={snap.today.drafts} />
              <Stat label="Waiting for you" value={snap.pending} hot={snap.pending > 0} />
            </div>
          </Panel>
          <Panel title="Pipeline" delay={160}>
            <ul className="space-y-2">
              {Object.entries(snap.pipeline).map(([stage, n]) => (
                <li key={stage} className="grid grid-cols-[5.5rem_1fr_2rem] items-center gap-3 text-[0.875rem]">
                  <span className="text-[var(--hq-muted)] capitalize">{stage}</span>
                  <span className="jv-bar">
                    <span style={{ width: `${(n / maxStage) * 100}%` }} />
                  </span>
                  <span className="text-right tabular-nums">{n}</span>
                </li>
              ))}
            </ul>
          </Panel>
          <Panel title="This week" delay={240}>
            <div className="grid grid-cols-3 gap-3">
              <Stat label="Leads" value={snap.week.leads} small />
              <Stat label="Open" value={snap.totals.open} small />
              <Stat label="Won" value={snap.totals.won} small />
            </div>
          </Panel>
        </div>

        {/* Centre: the core */}
        <div className="jv-center">
          <button type="button" onClick={micOn ? () => (mode === "standby" ? wake() : undefined) : engage} className="jv-core" aria-label={micOn ? "Wake JARVIS" : "Engage JARVIS"}>
            <Corona active={mode !== "off" && mode !== "standby"} />
            <Rings mode={mode} />
            <span className="jv-core-label">
              <span className="jv-core-mode">{mode === "off" ? (awake ? "Mic off" : "Engage") : MODE_LABEL[mode]}</span>
              <span className="jv-core-sub">{mode === "off" ? "Click to start JARVIS" : mode === "standby" ? "Say “Hey Jarvis”" : mode === "listening" ? "Go ahead, Asad" : ""}</span>
            </span>
          </button>
          <p className="jv-heard" aria-live="polite">
            {heard ? `“${heard}”` : mode === "listening" ? "…" : ""}
          </p>
        </div>

        {/* Right: the organisation */}
        <div className="jv-side">
          <Panel title="Departments" delay={120}>
            <ul className="space-y-3">
              {jarvisDepartments.map((d) => {
                const s = snap.depts[d];
                return (
                  <li key={d} className="flex gap-3">
                    <span className="mt-1.5 size-2 shrink-0 rounded-full" style={{ background: DEPTS[d].hue, boxShadow: `0 0 10px ${DEPTS[d].hue}` }} />
                    <div className="min-w-0 flex-1">
                      <p className="flex items-baseline justify-between gap-2 text-[0.9375rem]">
                        <span className="text-white">{DEPTS[d].name}</span>
                        <span className="text-[0.75rem] text-[var(--hq-dim)] tabular-nums">
                          {s.pending} waiting · {s.orders} {s.orders === 1 ? "order" : "orders"}
                        </span>
                      </p>
                      <p className="truncate text-[0.8125rem] text-[var(--hq-muted)]">{s.last ?? "No activity yet"}</p>
                    </div>
                  </li>
                );
              })}
            </ul>
          </Panel>
          <Panel title="Live feed" delay={200} grow>
            <ul className="jv-feed space-y-2.5">
              {snap.activity.length ? (
                snap.activity.slice(0, 9).map((a) => (
                  <li key={a.id} className="flex gap-2.5 text-[0.8125rem]">
                    {/* Relative times only after mount (they differ between server and browser), then refresh with the clock */}
                    <span className="w-14 shrink-0 text-[var(--hq-dim)] tabular-nums">{now ? timeAgo(a.at) : ""}</span>
                    <span className="min-w-0 text-[var(--hq-muted)]">
                      <span style={{ color: DEPTS[a.department].hue }}>{DEPTS[a.department].name}</span> {a.message}
                    </span>
                  </li>
                ))
              ) : (
                <li className="text-[0.8125rem] text-[var(--hq-dim)]">Nothing has happened yet today.</li>
              )}
            </ul>
          </Panel>
        </div>
      </main>

      {/* Bottom: the conversation and controls */}
      <footer className="jv-bottom">
        <ol className="jv-transcript" aria-label="Conversation with JARVIS">
          {last.map((t) => (
            <li key={t.id} className={t.who === "you" ? "jv-you" : "jv-jarvis"}>
              <span className="jv-label">{t.who === "you" ? "You" : "JARVIS"}</span>
              <p>{t.text}</p>
              {!!t.orders?.length && (
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {t.orders.map((o, i) => (
                    <span key={i} className="jv-chip" title={o.text}>
                      <span className="size-1.5 rounded-full" style={{ background: DEPTS[o.department].hue }} />
                      Order → {DEPTS[o.department].name}
                    </span>
                  ))}
                </div>
              )}
              {t.focus && t.focus !== "none" && (
                <Link href={FOCUS_LINK[t.focus].href} className="jv-chip jv-chip-link mt-1.5">
                  {FOCUS_LINK[t.focus].label} →
                </Link>
              )}
              {t.note && <p className="mt-1 text-[0.75rem] text-[#FFB38F]">{t.note}</p>}
            </li>
          ))}
        </ol>

        <form onSubmit={send} className="jv-controls hq-glass">
          <button
            type="button"
            onClick={micOn ? stopMic : engage}
            aria-pressed={micOn}
            aria-label={micOn ? "Turn the microphone off" : "Turn the microphone on"}
            className={`jv-icon-btn ${micOn ? "jv-icon-on" : ""}`}
          >
            <svg viewBox="0 0 24 24" className="size-5 fill-none stroke-current" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="9" y="3" width="6" height="11" rx="3" />
              <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
              {!micOn && <path d="M4 4l16 16" />}
            </svg>
          </button>
          <div className="jv-lang" role="group" aria-label="Language">
            <button type="button" aria-pressed={lang === "en"} onClick={() => setLang("en")}>
              EN
            </button>
            <button type="button" aria-pressed={lang === "ur"} onClick={() => setLang("ur")}>
              اردو
            </button>
          </div>
          <label htmlFor="jv-input" className="sr-only">
            Type a command for JARVIS
          </label>
          <input
            id="jv-input"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            maxLength={1000}
            autoComplete="off"
            placeholder={lang === "ur" ? "Jarvis ko hukm likhein… (jaise: aaj ki report kya hai?)" : "Type a command… (e.g. What's today's report?)"}
            className="jv-input"
          />
          <button type="button" onClick={toggleVoice} aria-pressed={voiceOn} aria-label={voiceOn ? "Mute JARVIS's voice" : "Unmute JARVIS's voice"} className={`jv-icon-btn ${voiceOn ? "" : "opacity-50"}`}>
            <svg viewBox="0 0 24 24" className="size-5 fill-none stroke-current" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M11 5 6 9H3v6h3l5 4z" />
              {voiceOn ? <path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13" /> : <path d="m16 9 5 6M21 9l-5 6" />}
            </svg>
          </button>
          <button type="submit" disabled={!typed.trim() || mode === "thinking"} className="jv-send" aria-label="Send to JARVIS">
            <svg viewBox="0 0 24 24" className="size-5 fill-none stroke-current" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 19V5M5 12l7-7 7 7" />
            </svg>
          </button>
        </form>
        {micIssue && (
          <p className="mt-2 text-center text-[0.8125rem] text-[#FFB38F]">
            {micIssue === "unsupported"
              ? "This browser can't listen for “Hey Jarvis”. Open JARVIS in Google Chrome, or type your commands."
              : "The microphone is blocked. Allow it for this site in Chrome's address bar, then click the mic button."}
          </p>
        )}
      </footer>
    </div>
  );
}

function Panel({ title, delay, grow, children }: { title: string; delay: number; grow?: boolean; children: React.ReactNode }) {
  return (
    <section className={`jv-panel hq-glass ${grow ? "jv-grow" : ""}`} style={{ "--d": `${delay}ms` } as React.CSSProperties}>
      <h2 className="jv-label mb-3">{title}</h2>
      {children}
    </section>
  );
}

function Stat({ label, value, hot, small }: { label: string; value: number; hot?: boolean; small?: boolean }) {
  return (
    <div className="jv-stat">
      <p className={`${small ? "text-2xl" : "text-[2rem]"} leading-none font-medium tabular-nums ${hot ? "text-[#FF9470]" : "text-white"}`}>{value}</p>
      <p className="mt-1.5 text-[0.75rem] text-[var(--hq-muted)]">{label}</p>
    </div>
  );
}

/** HUD rings around the core: ticks, arcs and a fast inner ring while it thinks. */
function Rings({ mode }: { mode: Mode }) {
  const ticks = Array.from({ length: 72 }, (_, i) => i);
  return (
    <svg viewBox="0 0 400 400" className="jv-rings" aria-hidden="true">
      <g className="hq-spin" opacity="0.55">
        {ticks.map((i) => {
          const a = (i / ticks.length) * Math.PI * 2;
          const r1 = i % 6 === 0 ? 186 : 191;
          // Rounded so the server and the browser print identical numbers (no hydration mismatch).
          const at = (r: number, f: (x: number) => number) => Math.round((200 + f(a) * r) * 100) / 100;
          return <line key={i} x1={at(r1, Math.cos)} y1={at(r1, Math.sin)} x2={at(196, Math.cos)} y2={at(196, Math.sin)} stroke="#F66135" strokeWidth={i % 6 === 0 ? 1.6 : 0.8} />;
        })}
      </g>
      <g className="hq-spin-rev">
        <circle cx="200" cy="200" r="172" fill="none" stroke="#FFB38F" strokeOpacity="0.35" strokeWidth="1.2" strokeDasharray="120 40 12 40" />
      </g>
      <g className={mode === "thinking" ? "hq-spin-fast" : "hq-spin"} opacity={mode === "off" ? 0.25 : 0.8}>
        <circle cx="200" cy="200" r="160" fill="none" stroke="#F66135" strokeWidth="2.5" strokeDasharray="60 190 30 220" strokeLinecap="round" />
      </g>
      {(mode === "listening" || mode === "speaking") && <circle className="jv-pulse" cx="200" cy="200" r="150" fill="none" stroke="#FFB38F" strokeWidth="1.5" />}
    </svg>
  );
}
