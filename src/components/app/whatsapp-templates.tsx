"use client";

import { useEffect, useId, useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { CircleCheck, CircleHelp, CircleSlash, Clock, Copy, FileText, ImagePlus, LoaderCircle, Plus, RefreshCw, Trash2, TriangleAlert, X } from "lucide-react";
import { addTemplateAction, removeTemplateAction } from "@/app/actions/broadcasts";
import type { TemplateRowDTO } from "@/lib/services/whatsapp-templates";
import { checkTemplateText, TEMPLATE_TEXT_MAX } from "@/lib/template-text";
import { shrinkPhoto } from "@/lib/shrink-photo";
import { cn } from "@/lib/utils";
import { InboxAutoRefresh } from "@/components/app/inbox";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

const STATUS: Record<TemplateRowDTO["status"], { label: string; tone: string; Icon: typeof Clock }> = {
  WAITING: { label: "Waiting for Meta", tone: "text-amber-700 dark:text-amber-400", Icon: Clock },
  APPROVED: { label: "Approved", tone: "text-emerald-700 dark:text-emerald-400", Icon: CircleCheck },
  REJECTED: { label: "Rejected", tone: "text-destructive", Icon: TriangleAlert },
  PAUSED: { label: "Paused", tone: "text-destructive", Icon: CircleSlash },
  GONE: { label: "Not in Meta", tone: "text-destructive", Icon: CircleSlash },
  UNKNOWN: { label: "Not checked", tone: "text-muted-foreground", Icon: CircleHelp },
};

/** The message as the customer sees it. */
export function MessagePreview({ text, photo, stopButton }: { text: string; photo: string | null; stopButton: boolean }) {
  return (
    <div className="rounded-xl bg-muted/60 p-3">
      <div className="max-w-sm overflow-hidden rounded-2xl rounded-bl-md border bg-background text-sm shadow-xs">
        {/* eslint-disable-next-line @next/next/no-img-element -- a picked file or our own photo route */}
        {photo ? <img src={photo} alt="Photo in the message" className="max-h-56 w-full object-cover" /> : null}
        <p className="px-3 py-2 break-words whitespace-pre-wrap">{text || <span className="text-muted-foreground">Your message shows here.</span>}</p>
        {stopButton ? <p className="border-t px-3 py-2 text-center font-medium text-sky-700 dark:text-sky-400">Stop offers</p> : null}
      </div>
    </div>
  );
}

type Draft = { title: string; category: "MARKETING" | "UTILITY"; language: string; text: string };
const EMPTY: Draft = { title: "", category: "MARKETING", language: "en", text: "" };

const TYPES = [
  { value: "MARKETING", label: "Offer or event", hint: "Festival wishes, offers, news. Can be sent in bulk. Has a \"Stop offers\" button." },
  { value: "UTILITY", label: "Service update", hint: "About one customer's own order or visit, e.g. \"your wig is ready\". Sent one by one from the chat." },
] as const;

function TemplateForm({ initial, shop, close }: { initial: Draft; shop: string; close: () => void }) {
  const id = useId();
  const router = useRouter();
  const [draft, setDraft] = useState(initial);
  const [photo, setPhoto] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const url = useMemo(() => (photo ? URL.createObjectURL(photo) : null), [photo]);
  useEffect(() => () => (url ? URL.revokeObjectURL(url) : undefined), [url]);
  const set = (p: Partial<Draft>) => {
    setDraft((d) => ({ ...d, ...p }));
    setError(null);
  };
  const filled = draft.text.replaceAll("{shop}", shop);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const problem = draft.title.trim() ? checkTemplateText(filled) : "Give the template a title.";
    if (problem) return setError(problem);
    start(async () => {
      try {
        const form = new FormData();
        for (const [k, v] of Object.entries(draft)) form.append(k, v);
        if (photo) form.append("photo", await shrinkPhoto(photo));
        const res = await addTemplateAction(form);
        if (!res.ok) return setError(res.error);
        toast.success("Sent to Meta for approval", { description: "This can take up to 24 hours. The list shows when it is approved." });
        close();
        router.refresh();
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not send the template.");
      }
    });
  };

  return (
    <form onSubmit={submit} className="space-y-4">
      <div className="space-y-1.5">
        <Label htmlFor={`${id}-title`}>Title</Label>
        <Input id={`${id}-title`} value={draft.title} onChange={(e) => set({ title: e.target.value })} maxLength={60} placeholder="e.g. Diwali offer" className="h-11" />
        <p className="text-xs text-muted-foreground">Only you see the title.</p>
      </div>
      <fieldset className="space-y-2">
        <legend className="mb-1.5 text-sm font-medium">Type</legend>
        {TYPES.map((t) => (
          <label key={t.value} className={cn("flex cursor-pointer items-start gap-3 rounded-xl border p-3", draft.category === t.value && "border-primary bg-primary/5")}>
            <input type="radio" name={`${id}-type`} checked={draft.category === t.value} onChange={() => set({ category: t.value })} className="mt-1 accent-primary" />
            <span>
              <span className="block text-sm font-medium">{t.label}</span>
              <span className="block text-xs text-muted-foreground">{t.hint}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <div className="space-y-1.5">
        <Label htmlFor={`${id}-text`}>Message</Label>
        <Textarea id={`${id}-text`} rows={5} value={draft.text} onChange={(e) => set({ text: e.target.value })} maxLength={TEMPLATE_TEXT_MAX} placeholder={"Hi {name}, happy Diwali from {shop}! Get 20% off all wigs until 5 November. Visit us or reply here."} />
        <p className="flex justify-between gap-3 text-xs text-muted-foreground">
          <span>{"{name} becomes the customer's name, {shop} your shop's name."}</span>
          <span className="tabular-nums">
            {filled.length}/{TEMPLATE_TEXT_MAX}
          </span>
        </p>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor={`${id}-lang`}>Language of the message</Label>
          <select id={`${id}-lang`} value={draft.language} onChange={(e) => set({ language: e.target.value })} className="h-11 w-full rounded-lg border bg-background px-3 text-sm">
            <option value="en">English</option>
            <option value="hi">Hindi</option>
          </select>
        </div>
        <div className="space-y-1.5">
          <p className="text-sm font-medium">Photo (optional)</p>
          {photo ? (
            <Button type="button" variant="outline" className="h-11 w-full" onClick={() => setPhoto(null)}>
              <X /> Remove photo
            </Button>
          ) : (
            <label className="flex h-11 cursor-pointer items-center justify-center gap-2 rounded-lg border text-sm font-medium hover:bg-accent">
              <ImagePlus className="size-4" /> Add a photo
              <input type="file" accept="image/jpeg,image/png,image/webp" className="sr-only" onChange={(e) => setPhoto(e.target.files?.[0] ?? null)} />
            </label>
          )}
        </div>
      </div>
      <MessagePreview text={filled.replace("{name}", "Priya")} photo={url} stopButton={draft.category === "MARKETING"} />
      {error ? (
        <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <DialogFooter className="gap-2 sm:gap-2">
        <Button type="button" variant="outline" className="h-11" onClick={close} disabled={pending}>
          Cancel
        </Button>
        <Button type="submit" className="h-11" disabled={pending}>
          {pending ? <LoaderCircle className="animate-spin" /> : null} Send to Meta for approval
        </Button>
      </DialogFooter>
    </form>
  );
}

/** Settings (owner): write a message, wait for Meta's approval, then use it in chats or in bulk. */
export function WhatsappTemplates({ connected, rows, error, shop }: { connected: boolean; rows: TemplateRowDTO[]; error: string | null; shop: string }) {
  const router = useRouter();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [deleting, setDeleting] = useState<TemplateRowDTO | null>(null);
  const [pending, start] = useTransition();
  const [checking, startCheck] = useTransition();

  const remove = () =>
    start(async () => {
      if (!deleting) return;
      const res = await removeTemplateAction(deleting.name);
      if (!res.ok) return void toast.error(res.error);
      toast.success("Template deleted");
      setDeleting(null);
      router.refresh();
    });

  return (
    <section className="space-y-4 rounded-2xl border bg-card p-5 shadow-xs sm:p-6">
      {rows.some((r) => r.status === "WAITING") && !draft ? <InboxAutoRefresh seconds={30} /> : null}
      <div>
        <h2 className="flex items-center gap-2 font-heading text-lg">
          <FileText className="size-4.5 text-emerald-600" /> Message templates
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          WhatsApp lets you write first to a customer (or after 24 hours without a message from them) only with a message Meta has approved. Write it here, wait for approval, then send it from a chat or in bulk. Meta charges for each one delivered.
        </p>
      </div>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {!connected ? <p className="text-sm text-muted-foreground">Connect WhatsApp first. Then you can make templates here.</p> : null}
      {rows.length ? (
        <ul className="divide-y rounded-xl border">
          {rows.map((r) => {
            const s = STATUS[r.status];
            return (
              <li key={`${r.name}-${r.language}`} className="flex gap-3 px-3 py-3">
                {/* eslint-disable-next-line @next/next/no-img-element -- our own photo route */}
                {r.photoOf ? <img src={`/api/whatsapp/template-photo/${r.photoOf}`} alt="" className="size-14 shrink-0 rounded-lg object-cover" /> : null}
                <div className="min-w-0 flex-1 space-y-1">
                  <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                    <span className="font-medium">{r.title}</span>
                    <span className="text-xs text-muted-foreground">{r.category === "MARKETING" ? "Offer or event" : r.category === "UTILITY" ? "Service update" : r.category.toLowerCase()}</span>
                    <span className={cn("inline-flex items-center gap-1 text-xs font-semibold", s.tone)}>
                      <s.Icon className="size-3.5" /> {s.label}
                    </span>
                  </p>
                  <p className="line-clamp-3 text-xs whitespace-pre-line text-muted-foreground">{r.text}</p>
                  {r.detail ? <p className="text-xs text-destructive">{r.detail}</p> : null}
                  {r.own ? (
                    <p className="-ml-2 flex flex-wrap gap-1">
                      <Button type="button" variant="ghost" size="sm" className="h-9" disabled={!connected} onClick={() => setDraft({ title: r.title, category: r.category === "UTILITY" ? "UTILITY" : "MARKETING", language: r.language, text: r.text })}>
                        <Copy /> Copy and edit
                      </Button>
                      <Button type="button" variant="ghost" size="sm" className="h-9 text-muted-foreground" onClick={() => setDeleting(r)}>
                        <Trash2 /> Delete
                      </Button>
                    </p>
                  ) : (
                    <p className="text-xs text-muted-foreground">Made in Meta&apos;s own website.</p>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      ) : connected && !error ? (
        <p className="text-sm text-muted-foreground">No templates yet.</p>
      ) : null}
      {connected ? (
        <div className="flex flex-wrap gap-2">
          <Button type="button" className="h-11" onClick={() => setDraft(EMPTY)}>
            <Plus /> New template
          </Button>
          <Button type="button" variant="outline" className="h-11" onClick={() => startCheck(() => router.refresh())} disabled={checking}>
            {checking ? <LoaderCircle className="animate-spin" /> : <RefreshCw />} Check again
          </Button>
        </div>
      ) : null}

      <Dialog open={draft !== null} onOpenChange={(o) => (o ? undefined : setDraft(null))}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>New message template</DialogTitle>
          </DialogHeader>
          {draft ? <TemplateForm initial={draft} shop={shop} close={() => setDraft(null)} /> : null}
        </DialogContent>
      </Dialog>

      <AlertDialog open={deleting !== null} onOpenChange={(o) => (o ? undefined : setDeleting(null))}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete &quot;{deleting?.title}&quot;?</AlertDialogTitle>
            <AlertDialogDescription>It is deleted in Meta too and can&apos;t be sent any more. Messages already sent stay in the chats.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={remove} disabled={pending} className="bg-destructive text-white hover:bg-destructive/90">
              {pending ? <LoaderCircle className="animate-spin" /> : null} Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
