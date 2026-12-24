"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";
import { LoaderCircle, Undo2 } from "lucide-react";
import { undoShopUseAction } from "@/app/actions/inventory";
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

/** Owner: takes back a "used in shop" entry made by mistake. */
export function UndoShopUse({ movementId, label }: { movementId: string; label: string }) {
  const [open, setOpen] = useState(false);
  const [pending, start] = useTransition();

  const undo = () =>
    start(async () => {
      const res = await undoShopUseAction(movementId);
      if (!res.ok) {
        toast.error(res.error);
        return;
      }
      toast.success("Undone", { description: "The stock is back and the cost is no longer counted." });
      setOpen(false);
    });

  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className="flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-destructive" aria-label={`Undo ${label}`} title="Undo">
        <Undo2 className="size-4" />
      </button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Undo this entry?</AlertDialogTitle>
            <AlertDialogDescription>{label} goes back into stock and its cost comes off Money spent.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={undo} disabled={pending} variant="destructive">
              {pending ? <LoaderCircle className="animate-spin" /> : null} Undo
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
