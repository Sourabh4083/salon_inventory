"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";
import { LoaderCircle, Plus, Trash2, Zap } from "lucide-react";
import { setQuickRepliesAction } from "@/app/actions/inbox";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";

/** Settings: saved answers staff can drop into a WhatsApp reply with one tap (prices, address, timings). */
export function QuickRepliesForm({ replies }: { replies: string[] }) {
  const [items, setItems] = useState<string[]>(replies.length ? replies : [""]);
  const [pending, start] = useTransition();

  const save = (ev: React.FormEvent) => {
    ev.preventDefault();
    start(async () => {
      const res = await setQuickRepliesAction(items);
      if (!res.ok) return void toast.error(res.error);
      const kept = [...new Set(items.map((i) => i.trim()).filter(Boolean))];
      setItems(kept.length ? kept : [""]);
      toast.success("Quick replies saved");
    });
  };

  return (
    <form onSubmit={save} className="space-y-4 rounded-2xl border bg-card p-5 shadow-xs sm:p-6">
      <div>
        <h2 className="flex items-center gap-2 font-heading text-lg">
          <Zap className="size-4.5 text-emerald-600" /> WhatsApp quick replies
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">Answers you give often (prices, the shop address, timings). In a WhatsApp chat, tap the lightning button to put one into the reply.</p>
      </div>
      <ul className="space-y-2">
        {items.map((text, i) => (
          <li key={i} className="flex items-start gap-2">
            <Textarea
              value={text}
              onChange={(e) => setItems((s) => s.map((x, j) => (j === i ? e.target.value : x)))}
              rows={2}
              maxLength={1000}
              placeholder="e.g. We are at Shop 12, MG Road. Open 10 AM to 8 PM, closed Tuesday."
              aria-label={`Quick reply ${i + 1}`}
            />
            <Button type="button" variant="ghost" size="icon-lg" className="size-11 shrink-0 text-muted-foreground" aria-label={`Remove quick reply ${i + 1}`} onClick={() => setItems((s) => (s.length > 1 ? s.filter((_, j) => j !== i) : [""]))}>
              <Trash2 />
            </Button>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" className="h-11" onClick={() => setItems((s) => [...s, ""])} disabled={items.length >= 30}>
          <Plus /> Add another
        </Button>
        <Button type="submit" className="h-11" disabled={pending}>
          {pending ? <LoaderCircle className="animate-spin" /> : null} Save quick replies
        </Button>
      </div>
    </form>
  );
}
