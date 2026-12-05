"use client";

import Link from "next/link";
import { useEffect, useId, useState, useTransition } from "react";
import { toast } from "sonner";
import { Banknote, LoaderCircle, Plus, Trash2 } from "lucide-react";
import { addSalaryPaymentAction, deleteSalaryPaymentAction } from "@/app/actions/employees";
import { advanceTotalAction } from "@/app/actions/advances";
import { absenceCutAction } from "@/app/actions/attendance";
import type { AttendanceSummary, MonthPayChanges } from "@/lib/services/attendance";
import type { EmployeeDTO, SalaryPaymentDTO } from "@/lib/services/employees";
import { formatMonth, isMonthParam, toDateParam, toMonthParam } from "@/lib/dates";
import { formatDate, formatMoney } from "@/lib/format";
import { zonedParts } from "@/lib/timezone";
import { fromPaise, toPaise, trimMoney } from "@/lib/money";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field } from "@/components/app/field";
import { NativeSelect } from "@/components/app/native-select";
import { PaymentChip } from "@/components/app/bill-badges";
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

function monthLabel(period: string | null) {
  return period ? formatMonth(period) : null;
}

export function SalaryPayments({
  employee,
  payments,
  paidThisYear,
  lastPaidOn,
  month,
  advances,
  absence,
  paidForMonth,
  currencySymbol,
}: {
  employee: EmployeeDTO;
  payments: SalaryPaymentDTO[];
  paidThisYear: string;
  lastPaidOn: string | null;
  /** The month the page is showing ("2026-09"); the tiles and the payment form follow it. */
  month: string;
  /** Advances taken in that month. */
  advances: string;
  /** That month's attendance: salary for the days with the shop, pay cut, and extra pay for Holidays worked. */
  absence: Pick<AttendanceSummary, "cutDays" | "deduction" | "extraDays" | "extraPay" | "salaryForMonth" | "daysWithShop" | "daysInMonth" | "monthOver" | "holidaysAllowed" | "holidaysUsed">;
  /** Already paid for that month (amount + advances taken off it); null = nothing paid yet. */
  paidForMonth: string | null;
  currencySymbol: string;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [toDelete, setToDelete] = useState<SalaryPaymentDTO | null>(null);
  const [deleting, startDelete] = useTransition();

  const remove = () => {
    if (!toDelete) return;
    const p = toDelete;
    startDelete(async () => {
      const res = await deleteSalaryPaymentAction(employee.id, p.id);
      if (!res.ok) {
        toast.error(res.error);
        return;
      }
      toast.success("Payment removed", { description: formatMoney(p.amount, currencySymbol) });
      setToDelete(null);
    });
  };

  // Someone who joined or left this month is due only the salary for the days with the shop.
  const base = absence.salaryForMonth ?? employee.monthlySalary;
  const partMonth = absence.salaryForMonth !== null && absence.daysWithShop < absence.daysInMonth;
  const toPay = base ? fromPaise(toPaise(base) - toPaise(absence.deduction) - toPaise(advances) + toPaise(absence.extraPay)) : null;
  const inMonth = month === toMonthParam() ? "this month" : `in ${formatMonth(month)}`;
  // Salary already paid, then the owner changed that month's attendance: show what is still due (or paid too much).
  const due = paidForMonth !== null && base ? toPaise(base) - toPaise(absence.deduction) + toPaise(absence.extraPay) - toPaise(paidForMonth) : 0;
  const tiles = [
    { label: "Monthly salary", value: formatMoney(employee.monthlySalary, currencySymbol) },
    ...(partMonth ? [{ label: `For ${absence.daysWithShop} of ${absence.daysInMonth} days with the shop`, value: formatMoney(absence.salaryForMonth, currencySymbol) }] : []),
    { label: `Cut for ${absence.cutDays} day${absence.cutDays === 1 ? "" : "s"} off ${inMonth}`, value: `− ${formatMoney(absence.deduction, currencySymbol)}` },
    { label: `Advances ${inMonth}`, value: `− ${formatMoney(advances, currencySymbol)}` },
    {
      label: absence.monthOver ? `Extra for ${absence.extraDays} Holiday${absence.extraDays === 1 ? "" : "s"} worked` : `Holidays ${inMonth}: ${absence.holidaysUsed} of ${absence.holidaysAllowed} used`,
      value: absence.monthOver ? `+ ${formatMoney(absence.extraPay, currencySymbol)}` : "Paid after month end",
    },
    { label: month === toMonthParam() ? "To pay this month (so far)" : `To pay for ${formatMonth(month)}`, value: formatMoney(toPay, currencySymbol) },
    { label: `Paid in ${zonedParts(new Date()).year}`, value: formatMoney(paidThisYear, currencySymbol) },
    { label: "Last paid", value: lastPaidOn ? formatDate(lastPaidOn) : "—" },
  ];

  return (
    <section className="space-y-3" aria-labelledby={`${id}-heading`}>
      <div className="flex items-center justify-between gap-3">
        <h2 id={`${id}-heading`} className="flex items-center gap-2 font-heading text-lg">
          <Banknote className="size-4.5 text-primary" /> Salary
        </h2>
        <Button size="lg" className="h-11" onClick={() => setOpen(true)}>
          <Plus /> Record payment
        </Button>
      </div>

      {due !== 0 ? (
        <p
          role="status"
          className={cn(
            "rounded-lg border px-3 py-2 text-sm font-medium",
            due > 0 ? "border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200" : "border-sky-300 bg-sky-50 text-sky-900 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-200",
          )}
        >
          Salary for {formatMonth(month)} is already paid, but the attendance changed since:{" "}
          {due > 0 ? `${formatMoney(fromPaise(due), currencySymbol)} more due.` : `${formatMoney(fromPaise(-due), currencySymbol)} paid too much.`}
        </p>
      ) : null}

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 sm:gap-3">
        {tiles.map((t) => (
          <div key={t.label} className="rounded-2xl border bg-card p-3 shadow-xs sm:p-4">
            <p className="text-xs text-muted-foreground">{t.label}</p>
            <p className="mt-1 truncate text-lg font-semibold tabular-nums sm:text-2xl">{t.value}</p>
          </div>
        ))}
      </div>

      {payments.length ? (
        <ul className="divide-y rounded-2xl border bg-card shadow-xs">
          {payments.map((p) => (
            <li key={p.id} className="flex items-center gap-3 px-4 py-3">
              <div className="min-w-0 flex-1">
                <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
                  {monthLabel(p.periodMonth) ? <span>Salary for {monthLabel(p.periodMonth)}</span> : <span>Salary payment</span>}
                  <PaymentChip method={p.paymentMethod} />
                </p>
                <p className="text-xs text-muted-foreground">
                  Paid {formatDate(p.paidOn)} · by {p.createdByName}
                  {p.absenceDeducted && toPaise(p.absenceDeducted) > 0 ? ` · ${formatMoney(p.absenceDeducted, currencySymbol)} cut for days off` : ""}
                  {p.advanceDeducted && toPaise(p.advanceDeducted) > 0 ? ` · ${formatMoney(p.advanceDeducted, currencySymbol)} advances deducted` : ""}
                  {p.holidayExtraPaid && toPaise(p.holidayExtraPaid) > 0 ? ` · + ${formatMoney(p.holidayExtraPaid, currencySymbol)} for Holidays worked` : ""}
                  {p.note ? ` · “${p.note}”` : ""}
                </p>
              </div>
              <p className="shrink-0 text-base font-semibold tabular-nums">{formatMoney(p.amount, currencySymbol)}</p>
              <Button size="icon-sm" variant="ghost" className="shrink-0 text-muted-foreground hover:text-destructive" aria-label="Delete payment" onClick={() => setToDelete(p)}>
                <Trash2 />
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="rounded-2xl border border-dashed px-4 py-6 text-center text-sm text-muted-foreground">No salary payments recorded yet.</p>
      )}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="font-heading text-xl">Record salary payment</DialogTitle>
            <DialogDescription>{employee.name}</DialogDescription>
          </DialogHeader>
          {open ? <PaymentForm employee={employee} month={month} currencySymbol={currencySymbol} close={() => setOpen(false)} /> : null}
        </DialogContent>
      </Dialog>

      <AlertDialog open={toDelete !== null} onOpenChange={(o) => !o && setToDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove this payment?</AlertDialogTitle>
            <AlertDialogDescription>
              {toDelete ? `${formatMoney(toDelete.amount, currencySymbol)} paid on ${formatDate(toDelete.paidOn)} will be removed from the salary history.` : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={remove} disabled={deleting} variant="destructive">
              {deleting ? <LoaderCircle className="animate-spin" /> : null} Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

function PaymentForm({ employee, month, currencySymbol, close }: { employee: EmployeeDTO; month: string; currencySymbol: string; close: () => void }) {
  const id = useId();
  const [amount, setAmount] = useState(employee.monthlySalary ? trimMoney(employee.monthlySalary) : "");
  const [paidOn, setPaidOn] = useState(toDateParam(new Date()));
  const [periodMonth, setPeriodMonth] = useState(month);
  // Advances and the attendance pay cut for the chosen month; subtracted from the salary to suggest the amount.
  const [cuts, setCuts] = useState<{ month: string; advances: string; pay: MonthPayChanges } | null>(null);
  const [method, setMethod] = useState<"CASH" | "UPI" | "CARD">("CASH");
  const [note, setNote] = useState("");
  const [fieldErr, setFieldErr] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  useEffect(() => {
    if (!isMonthParam(periodMonth)) return;
    let stale = false;
    void Promise.all([advanceTotalAction(employee.id, periodMonth), absenceCutAction(employee.id, periodMonth)]).then(([adv, abs]) => {
      if (stale || !adv.ok || !abs.ok) return;
      setCuts({ month: periodMonth, advances: adv.data, pay: abs.data });
      // Someone who joined or left this month is paid only for the days with the shop.
      const salary = abs.data.salaryForMonth ?? employee.monthlySalary;
      if (salary)
        setAmount(trimMoney(fromPaise(Math.max(0, toPaise(salary) - toPaise(adv.data) - toPaise(abs.data.deduction) + toPaise(abs.data.extraPay)))));
    });
    return () => {
      stale = true;
    };
  }, [employee.id, employee.monthlySalary, periodMonth]);

  const current = cuts && cuts.month === periodMonth ? cuts : null;
  const deducted = current && toPaise(current.advances) > 0 ? current.advances : null;
  const pay = current?.pay ?? null;
  const absence = pay && toPaise(pay.deduction) > 0 ? pay.deduction : null;
  const extra = pay && toPaise(pay.extraPay) > 0 ? pay.extraPay : null;
  // Joined or left during the month: only part of the salary is due.
  const partMonth = pay && pay.salaryForMonth !== null && pay.daysWithShop < pay.daysInMonth ? pay : null;
  const base = partMonth ? partMonth.salaryForMonth : employee.monthlySalary;
  // The salary waits until the month is over and every day of it is marked.
  const blocked = !pay
    ? null
    : !pay.monthOver
      ? `${formatMonth(periodMonth)} isn't over yet. Pay the salary after the month ends.`
      : pay.notMarkedDays.length
        ? `${pay.notMarkedDays.length} day${pay.notMarkedDays.length === 1 ? "" : "s"} not marked in ${formatMonth(periodMonth)}: ${pay.notMarkedDays.map((d) => Number(d.slice(8))).join(", ")}. Mark them first.`
        : null;

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setFieldErr({});
    setError(null);
    start(async () => {
      const res = await addSalaryPaymentAction({ employeeId: employee.id, amount, paidOn, periodMonth, paymentMethod: method, note, advanceDeducted: deducted ?? undefined, absenceDeducted: absence ?? undefined, holidayExtraPaid: extra ?? undefined });
      if (!res.ok) {
        setFieldErr(res.fieldErrors ?? {});
        setError(res.fieldErrors ? null : res.error);
        return;
      }
      toast.success("Salary payment recorded", { description: `${formatMoney(res.data.amount, currencySymbol)} · ${employee.name}` });
      close();
    });
  };

  return (
    <form onSubmit={submit} className="space-y-4">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field label={`Amount (${currencySymbol})`} htmlFor={`${id}-amount`} required error={fieldErr.amount}>
          <Input id={`${id}-amount`} className="h-11 text-base" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="e.g. 15000" autoFocus aria-invalid={Boolean(fieldErr.amount)} />
        </Field>
        <Field label="Paid on" htmlFor={`${id}-date`} required error={fieldErr.paidOn}>
          <Input id={`${id}-date`} type="date" className="h-11 text-base" value={paidOn} onChange={(e) => setPaidOn(e.target.value)} aria-invalid={Boolean(fieldErr.paidOn)} />
        </Field>
        <Field label="Salary for month" htmlFor={`${id}-month`} error={fieldErr.periodMonth}>
          <Input id={`${id}-month`} type="month" className="h-11 text-base" value={periodMonth} onChange={(e) => setPeriodMonth(e.target.value)} aria-invalid={Boolean(fieldErr.periodMonth)} />
        </Field>
        <Field label="Paid by" htmlFor={`${id}-method`}>
          <NativeSelect id={`${id}-method`} className="h-11" value={method} onChange={(e) => setMethod(e.target.value as "CASH" | "UPI" | "CARD")}>
            <option value="CASH">Cash</option>
            <option value="UPI">UPI</option>
            <option value="CARD">Card / bank</option>
          </NativeSelect>
        </Field>
        {blocked ? (
          <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive sm:col-span-2">
            {blocked}{" "}
            <Link href={`/attendance?view=month&month=${periodMonth}`} className="font-medium underline">
              Open attendance
            </Link>
          </p>
        ) : null}
        {!blocked && (deducted || absence || extra || partMonth) ? (
          <p className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 sm:col-span-2 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
            Salary {formatMoney(employee.monthlySalary, currencySymbol)}
            {partMonth ? ` for ${partMonth.daysWithShop} of ${partMonth.daysInMonth} days with the shop = ${formatMoney(partMonth.salaryForMonth, currencySymbol)}` : ""}
            {absence ? ` − ${formatMoney(absence, currencySymbol)} for ${pay!.cutDays} day${pay!.cutDays === 1 ? "" : "s"} off` : ""}
            {deducted ? ` − advances ${formatMoney(deducted, currencySymbol)}` : ""}
            {extra ? ` + ${formatMoney(extra, currencySymbol)} for ${pay!.extraDays} Holiday${pay!.extraDays === 1 ? "" : "s"} worked` : ""} in {formatMonth(periodMonth)} ={" "}
            {formatMoney(fromPaise(toPaise(base) - toPaise(absence) - toPaise(deducted) + toPaise(extra)), currencySymbol)}
          </p>
        ) : null}
        <Field label="Note (optional)" htmlFor={`${id}-note`} error={fieldErr.note} className="sm:col-span-2">
          <Input id={`${id}-note`} className="h-11" value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Advance, bonus, deducted 2 days" maxLength={300} />
        </Field>
      </div>
      {error ? (
        <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <DialogFooter className="gap-2 sm:gap-2">
        <Button type="button" variant="outline" size="lg" className="h-11 flex-1 sm:flex-none" onClick={close} disabled={pending}>
          Cancel
        </Button>
        <Button type="submit" size="lg" className="h-11 flex-1 sm:flex-none" disabled={pending || Boolean(blocked)}>
          {pending ? <LoaderCircle className="animate-spin" /> : <Banknote />} Save payment
        </Button>
      </DialogFooter>
    </form>
  );
}
