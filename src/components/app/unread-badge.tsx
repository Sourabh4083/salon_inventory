"use client";

import { useEffect, useSyncExternalStore } from "react";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";

/**
 * WhatsApp alerts shared by every badge on the page: unread chats (green) and chats waiting past
 * the reply target (red). Checked every 30 seconds, when the tab comes back into view, and after
 * moving to another page. With alerts turned on (once per browser), a new message or a chat
 * turning late also shows a browser notification with a short beep, while the app is open in a tab.
 */

type Alerts = {
  unread: number;
  late: number;
  latest: { id: string; name: string; preview: string | null; at: string } | null;
  latestLate: { id: string; name: string; since: string; dueAt: string } | null;
};

const EMPTY: Alerts = { unread: 0, late: 0, latest: null, latestLate: null };
let state: Alerts = EMPTY;
let loaded = false;
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;
let inFlight = false;

const ALERTS_KEY = "whatsapp-alerts";

export function alertsEnabled(): boolean {
  return typeof window !== "undefined" && "Notification" in window && Notification.permission === "granted" && localStorage.getItem(ALERTS_KEY) === "on";
}

export function setAlertsEnabled(on: boolean) {
  localStorage.setItem(ALERTS_KEY, on ? "on" : "off");
  listeners.forEach((l) => l());
}

/** A short two-tone beep made in the browser (no sound file). */
export function beep() {
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new Ctx();
    [880, 660].forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, ctx.currentTime + i * 0.18);
      gain.gain.exponentialRampToValueAtTime(0.25, ctx.currentTime + i * 0.18 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + i * 0.18 + 0.16);
      osc.connect(gain).connect(ctx.destination);
      osc.start(ctx.currentTime + i * 0.18);
      osc.stop(ctx.currentTime + i * 0.18 + 0.17);
    });
    setTimeout(() => void ctx.close(), 800);
  } catch {
    // No sound available: the notification still shows.
  }
}

function notify(title: string, body: string, chatId: string, tag: string) {
  if (!alertsEnabled()) return;
  // Several tabs open: only one of them speaks for each event.
  const seenKey = `whatsapp-alert:${tag}`;
  if (localStorage.getItem(seenKey)) return;
  localStorage.setItem(seenKey, "1");
  const n = new Notification(title, { body, tag, icon: "/favicon.ico" });
  n.onclick = () => {
    window.focus();
    // Runs from the browser notification, outside React, so there is no router to push with.
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    window.location.href = `/inbox/${chatId}`;
    n.close();
  };
  beep();
}

function minutesSince(iso: string) {
  return Math.max(1, Math.round((Date.now() - new Date(iso).getTime()) / 60_000));
}

function announce(prev: Alerts, next: Alerts) {
  if (!loaded) return;
  if (next.latest && next.latest.at !== prev.latest?.at) {
    notify(`WhatsApp: ${next.latest.name}`, next.latest.preview ?? "New message", next.latest.id, `msg-${next.latest.id}-${next.latest.at}`);
  }
  if (next.latestLate && next.latestLate.dueAt !== prev.latestLate?.dueAt) {
    notify(`Waiting ${minutesSince(next.latestLate.since)} min: ${next.latestLate.name}`, "No reply yet. Tap to answer.", next.latestLate.id, `late-${next.latestLate.id}-${next.latestLate.dueAt}`);
  }
}

async function check() {
  if (inFlight || document.visibilityState === "hidden") return;
  inFlight = true;
  try {
    const res = await fetch("/api/inbox/unread", { cache: "no-store" });
    if (res.ok) {
      const next = { ...EMPTY, ...((await res.json()) as Partial<Alerts>) };
      const prev = state;
      state = next;
      announce(prev, next);
      loaded = true;
      if (prev.unread !== next.unread || prev.late !== next.late) listeners.forEach((l) => l());
    }
  } catch {
    // Offline: keep the last numbers.
  } finally {
    inFlight = false;
  }
}

/** Re-counts now, e.g. after a chat was read. */
export const refreshAlerts = check;

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (!timer) {
    timer = setInterval(check, 30_000);
    document.addEventListener("visibilitychange", check);
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size && timer) {
      clearInterval(timer);
      timer = null;
      document.removeEventListener("visibilitychange", check);
    }
  };
}

const unreadSnap = () => state.unread;
const lateSnap = () => state.late;
const zero = () => 0;

function useAlertsRefresh() {
  const pathname = usePathname();
  useEffect(() => {
    void check();
  }, [pathname]);
}

export function useUnreadChats(): number {
  useAlertsRefresh();
  return useSyncExternalStore(subscribe, unreadSnap, zero);
}

export function useLateChats(): number {
  useAlertsRefresh();
  return useSyncExternalStore(subscribe, lateSnap, zero);
}

export function useAlertsOn(): boolean {
  return useSyncExternalStore(subscribe, alertsEnabled, () => false);
}

/** Green: unread chats. Red: chats waiting past the reply target. */
export function UnreadBadge({ className }: { className?: string }) {
  const unread = useUnreadChats();
  const late = useLateChats();
  if (!unread && !late) return null;
  return (
    <span className={cn("ml-auto inline-flex items-center gap-1", className)}>
      {late ? (
        <span className="inline-flex min-w-5 items-center justify-center rounded-full bg-destructive px-1.5 text-[11px] font-semibold text-white tabular-nums" aria-label={`${late} waiting too long`}>
          {late > 99 ? "99+" : late}
        </span>
      ) : null}
      {unread ? (
        <span className="inline-flex min-w-5 items-center justify-center rounded-full bg-emerald-600 px-1.5 text-[11px] font-semibold text-white tabular-nums" aria-label={`${unread} unread chats`}>
          {unread > 99 ? "99+" : unread}
        </span>
      ) : null}
    </span>
  );
}
