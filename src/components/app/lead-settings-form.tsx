"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";
import { Clock3, LoaderCircle } from "lucide-react";
import { setLeadSettingsAction } from "@/app/actions/inbox";
import type { LeadSettings } from "@/lib/services/settings";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field } from "@/components/app/field";

/** Settings: shop hours and reply target for "late" chats, and who gets the 11 AM / 8 PM WhatsApp summary. */
export function LeadSettingsForm({ settings }: { settings: LeadSettings }) {
  const [opens, setOpens] = useState(settings.opens);
  const [closes, setCloses] = useState(settings.closes);
  const [target, setTarget] = useState(String(settings.replyTargetMinutes));
  const [phones, setPhones] = useState(settings.summaryPhones.join("\n"));
  const [pending, start] = useTransition();

  const save = (ev: React.FormEvent) => {
    ev.preventDefault();
    start(async () => {
      const res = await setLeadSettingsAction({ opens, closes, replyTargetMinutes: target, summaryPhones: phones.split(/[\n,]+/) });
      if (!res.ok) return void toast.error(res.error);
      toast.success("WhatsApp lead settings saved");
    });
  };

  return (
    <form onSubmit={save} className="space-y-4 rounded-2xl border bg-card p-5 shadow-xs sm:p-6">
      <div>
        <h2 className="flex items-center gap-2 font-heading text-lg">
          <Clock3 className="size-4.5 text-emerald-600" /> WhatsApp leads
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          A customer message turns red as &quot;late&quot; when nobody replies within the target, counting only shop hours (and not on shop closed days). A message at night waits quietly until opening.
        </p>
      </div>
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
        <Field label="Shop opens" htmlFor="lead-opens">
          <Input id="lead-opens" type="time" value={opens} onChange={(e) => setOpens(e.target.value)} className="h-11" required />
        </Field>
        <Field label="Shop closes" htmlFor="lead-closes">
          <Input id="lead-closes" type="time" value={closes} onChange={(e) => setCloses(e.target.value)} className="h-11" required />
        </Field>
        <Field label="Reply within (minutes)" htmlFor="lead-target">
          <Input id="lead-target" type="number" min={1} max={600} inputMode="numeric" value={target} onChange={(e) => setTarget(e.target.value)} className="h-11" required />
        </Field>
      </div>
      <Field label="Send the 11 AM and 8 PM lead summary to" htmlFor="lead-phones" hint="One WhatsApp number per line (owners). Needs the approved lead_summary template in WhatsApp Manager.">
        <textarea
          id="lead-phones"
          value={phones}
          onChange={(e) => setPhones(e.target.value)}
          rows={2}
          placeholder="98765 43210"
          className="w-full rounded-lg border bg-background px-3 py-2 text-sm"
        />
      </Field>
      <Button type="submit" className="h-11" disabled={pending}>
        {pending ? <LoaderCircle className="animate-spin" /> : null} Save
      </Button>
    </form>
  );
}
