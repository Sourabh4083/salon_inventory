"use client";

import { useEffect, useRef, useState, useSyncExternalStore, useTransition } from "react";
import Script from "next/script";
import { toast } from "sonner";
import { CircleCheck, LoaderCircle, MessageCircle, TriangleAlert } from "lucide-react";
import { connectWhatsappAction, finishWhatsappSetupAction } from "@/app/actions/whatsapp";
import type { ConnectionDTO, ConnectSetup } from "@/lib/services/whatsapp-connection";
import { isMetaOrigin, parseSignupMessage, type SignupMessage } from "@/lib/embedded-signup";
import { formatDate } from "@/lib/format";
import { Button } from "@/components/ui/button";

type FacebookSdk = {
  init(options: { appId: string; autoLogAppEvents: boolean; xfbml: boolean; version: string }): void;
  login(callback: (response: { authResponse?: { code?: string } | null }) => void, options: Record<string, unknown>): void;
};

declare global {
  interface Window {
    FB?: FacebookSdk;
  }
}

const WARN_DAYS = 7;
const never = () => () => {};

/** Settings (owner): links the shop's WhatsApp Business number through Meta's popup. */
export function ConnectWhatsapp({ setup, connection }: { setup: ConnectSetup | null; connection: ConnectionDTO | null }) {
  const [ready, setReady] = useState(false);
  const [open, setOpen] = useState(false);
  const [pending, start] = useTransition();
  // Meta's login only runs on https pages.
  const secure = useSyncExternalStore(never, () => window.location.protocol === "https:", () => true);
  const [now] = useState(() => Date.now());
  // The popup answers twice, in either order: a message with the ids, and a callback with the code.
  const answer = useRef<{ code: string | null; message: SignupMessage | null; timer: number | null }>({ code: null, message: null, timer: null });

  const stop = () => {
    if (answer.current.timer) window.clearTimeout(answer.current.timer);
    answer.current = { code: null, message: null, timer: null };
    setOpen(false);
  };

  const tryConnect = () => {
    const { code, message } = answer.current;
    if (message && message.kind !== "finished") {
      stop();
      if (message.kind === "error") toast.error(`Meta: ${message.message}`);
      if (message.kind === "wrong-number") toast.error("That number is not on the WhatsApp Business phone app. Connect again and choose your existing WhatsApp Business app.");
      return;
    }
    if (!code || !message) return;
    stop();
    start(async () => {
      const res = await connectWhatsappAction({ code, businessAccountId: message.businessAccountId, phoneNumberId: message.phoneNumberId });
      if (!res.ok) return void toast.error(res.error);
      if (res.data.warning) toast.warning(`${res.data.phone} is connected, but setup is not finished: ${res.data.warning}`);
      else toast.success(`WhatsApp connected: ${res.data.phone}`);
    });
  };

  const latest = useRef(tryConnect);
  useEffect(() => {
    latest.current = tryConnect;
  });

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (!isMetaOrigin(event.origin)) return;
      const message = parseSignupMessage(event.data);
      if (!message) return;
      answer.current.message = message;
      latest.current();
    };
    window.addEventListener("message", onMessage);
    const waiting = answer.current;
    return () => {
      window.removeEventListener("message", onMessage);
      if (waiting.timer) window.clearTimeout(waiting.timer);
    };
  }, []);

  const connect = () => {
    if (!setup || !window.FB) return;
    stop();
    setOpen(true);
    window.FB.login(
      (response) => {
        const code = response.authResponse?.code;
        if (!code) {
          // Closed on the very last screen: Meta finished, but gave us no code to use.
          if (answer.current.message?.kind === "finished") toast.error("Meta's window was closed too early. Press Connect again and use its Finish button.");
          stop();
          return;
        }
        answer.current.code = code;
        latest.current();
        if (answer.current.code) {
          answer.current.timer = window.setTimeout(() => {
            stop();
            toast.error("Meta did not send the number's details. Please press Connect again.");
          }, 10_000);
        }
      },
      {
        config_id: setup.configId,
        response_type: "code",
        override_default_response_type: true,
        // Coexistence: keep the number on the WhatsApp Business phone app.
        extras: { setup: {}, featureType: "whatsapp_business_app_onboarding", sessionInfoVersion: "3" },
      },
    );
  };

  const finish = () =>
    start(async () => {
      const res = await finishWhatsappSetupAction();
      if (!res.ok) return void toast.error(res.error);
      if (res.data.warning) toast.error(res.data.warning);
      else toast.success("WhatsApp setup finished");
    });

  const live = connection !== null && !connection.disconnectedAt;
  const expiresSoon = live && connection.tokenExpiresAt !== null && new Date(connection.tokenExpiresAt).getTime() - now < WARN_DAYS * 86_400_000;
  const needsConnect = !live || connection.tokenEnded || expiresSoon;
  const busy = pending || open;

  return (
    <section className="space-y-4 rounded-2xl border bg-card p-5 shadow-xs sm:p-6">
      {setup && needsConnect && secure ? (
        <Script
          src="https://connect.facebook.net/en_US/sdk.js"
          strategy="afterInteractive"
          onReady={() => {
            window.FB?.init({ appId: setup.appId, autoLogAppEvents: false, xfbml: false, version: "v23.0" });
            setReady(Boolean(window.FB));
          }}
          onError={() => toast.error("Could not load Meta's login. Turn off any ad blocker for this page and reload.")}
        />
      ) : null}
      <div>
        <h2 className="flex items-center gap-2 font-heading text-lg">
          <MessageCircle className="size-4.5 text-emerald-600" /> Connect WhatsApp
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">Links the shop&apos;s WhatsApp Business number to the inbox. The number keeps working on the phone as well.</p>
      </div>

      {live ? (
        <div className="space-y-1 text-sm">
          <p className="flex flex-wrap items-center gap-2 font-medium">
            <CircleCheck className="size-4 text-emerald-600" /> {connection.phone}
            {connection.name ? <span className="font-normal text-muted-foreground">{connection.name}</span> : null}
          </p>
          <p className="text-muted-foreground">Connected on {formatDate(connection.connectedAt)}</p>
          {connection.historyDeclined ? (
            <p className="text-muted-foreground">Old chats were not shared from the phone.</p>
          ) : connection.importMissed ? (
            <p className="text-muted-foreground">Contacts or old chats were not brought in: Meta only allows it in the first 24 hours.</p>
          ) : connection.setupDone ? (
            <p className="text-muted-foreground">{connection.historyProgress >= 100 ? "Old chats are in." : `Bringing in old chats: ${connection.historyProgress}%`}</p>
          ) : null}
        </div>
      ) : null}

      {connection?.disconnectedAt ? (
        <Warning>
          {connection.phone} was disconnected on {formatDate(connection.disconnectedAt)}
          {connection.disconnectReason ? `: ${connection.disconnectReason}` : ""}. Old chats stay here; connect again to send and receive.
        </Warning>
      ) : null}
      {live && connection.tokenEnded ? <Warning>The connection has ended, so replies can&apos;t be sent from here. Connect again.</Warning> : null}
      {live && !connection.tokenEnded && expiresSoon ? <Warning>The connection ends on {formatDate(connection.tokenExpiresAt!)}. Connect again before then.</Warning> : null}

      {live && !connection.setupDone && !connection.tokenEnded ? (
        <div className="space-y-3">
          <Warning>Setup is not finished.{connection.importOpen ? " Contacts and old chats can only be brought in during the first 24 hours." : ""}</Warning>
          <Button type="button" className="h-11" onClick={finish} disabled={busy}>
            {pending ? <LoaderCircle className="animate-spin" /> : null} Finish setup
          </Button>
        </div>
      ) : null}

      {needsConnect ? (
        !setup ? (
          <p className="text-sm text-muted-foreground">Not ready yet: META_APP_ID, META_LOGIN_CONFIG_ID and WHATSAPP_APP_SECRET must be set on the server first.</p>
        ) : !secure ? (
          <p className="text-sm text-muted-foreground">Meta only allows this on the live https address of the app, not here.</p>
        ) : (
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">
              Keep the shop phone with you. In Meta&apos;s window choose to connect your <strong>existing WhatsApp Business app</strong>. WhatsApp Web and other linked devices are logged out and need linking again.
            </p>
            <Button type="button" className="h-11" onClick={connect} disabled={!ready || busy}>
              {busy || !ready ? <LoaderCircle className="animate-spin" /> : null} {pending ? "Connecting…" : open ? "Finish in Meta's window…" : connection ? "Connect again" : "Connect WhatsApp"}
            </Button>
          </div>
        )
      ) : null}
    </section>
  );
}

function Warning({ children }: { children: React.ReactNode }) {
  return (
    <p className="flex gap-2 rounded-lg bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-500/10 dark:text-amber-200">
      <TriangleAlert className="mt-0.5 size-4 shrink-0" /> <span>{children}</span>
    </p>
  );
}
