"use client";

import { useId, useState, useTransition } from "react";
import { toast } from "sonner";
import { LoaderCircle, MessageCircle, RotateCcw } from "lucide-react";
import { setMessageTemplatesAction } from "@/app/actions/settings";
import { DEFAULT_MESSAGES, MESSAGE_KINDS, MESSAGE_LABEL, PLACEHOLDERS, fillMessage, type MessageKind, type MessageTemplates } from "@/lib/customer-messages";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Field } from "@/components/app/field";

const SAMPLE = { name: "Priya", product: "Lace Wig", boughtOn: "2026-05-02T00:00:00.000Z", dueOn: "2026-12-05T00:00:00.000Z", amount: "800" };

/** Settings: the WhatsApp texts behind the Customers / Calls buttons, with a live preview. */
export function MessageTemplatesForm({ templates, shop, currencySymbol }: { templates: MessageTemplates; shop: string; currencySymbol: string }) {
  const id = useId();
  const [values, setValues] = useState<MessageTemplates>(templates);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [pending, start] = useTransition();
  const set = (k: MessageKind, v: string) => setValues((s) => ({ ...s, [k]: v }));

  const save = (ev: React.FormEvent) => {
    ev.preventDefault();
    setErrors({});
    start(async () => {
      const res = await setMessageTemplatesAction(values);
      if (!res.ok) {
        setErrors(res.fieldErrors ?? {});
        toast.error(res.error);
        return;
      }
      // An emptied box goes back to the built-in text.
      setValues((s) => Object.fromEntries(MESSAGE_KINDS.map((k) => [k, s[k].trim() || DEFAULT_MESSAGES[k]])) as MessageTemplates);
      toast.success("WhatsApp messages saved");
    });
  };

  return (
    <form onSubmit={save} className="space-y-5 rounded-2xl border bg-card p-5 shadow-xs sm:p-6">
      <div>
        <h2 className="flex items-center gap-2 font-heading text-lg">
          <MessageCircle className="size-4.5 text-emerald-600" /> WhatsApp messages
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          The text that is typed for staff when they tap a WhatsApp button on Customers or Calls. They check it and press Send in WhatsApp; the app never sends anything by itself, so it costs nothing.
        </p>
      </div>
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        {MESSAGE_KINDS.map((k) => (
          <div key={k} className="space-y-2">
            <Field label={MESSAGE_LABEL[k].title} htmlFor={`${id}-${k}`} hint={`${MESSAGE_LABEL[k].hint} You can use ${PLACEHOLDERS[k].join(" ")}`} error={errors[k]}>
              <Textarea id={`${id}-${k}`} rows={4} value={values[k]} onChange={(e) => set(k, e.target.value)} maxLength={1000} />
            </Field>
            <div className="flex items-start justify-between gap-2">
              <p className="min-w-0 flex-1 rounded-lg bg-muted/60 px-3 py-2 text-xs whitespace-pre-line">{fillMessage(values[k] || DEFAULT_MESSAGES[k], { ...SAMPLE, shop, currencySymbol })}</p>
              {values[k] !== DEFAULT_MESSAGES[k] ? (
                <Button type="button" variant="ghost" size="sm" className="shrink-0 text-muted-foreground" onClick={() => set(k, DEFAULT_MESSAGES[k])}>
                  <RotateCcw /> Default
                </Button>
              ) : null}
            </div>
          </div>
        ))}
      </div>
      <Button type="submit" size="lg" className="h-11" disabled={pending}>
        {pending ? <LoaderCircle className="animate-spin" /> : null} Save messages
      </Button>
    </form>
  );
}
