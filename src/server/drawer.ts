import "server-only";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { creditLedger, drawerWithdrawals, expenses, orders, wagePayments, workerAdvances } from "@/db/schema";
import type { Exec } from "@/db";
import { audit } from "./audit";
import { getSettings } from "./settings";
import { assertInt } from "@/lib/money";
import { shiftInfo } from "@/lib/time";

export const DRAWER_REASON_AR: Record<string, string> = {
  bank: "إيداع بنك", purchase: "مشتريات", owner: "أخذتُه لنفسي", fixed: "مصاريف ثابتة (إيجار/فواتير)", other: "أخرى", adjustment: "تسوية بعد العدّ", deposit: "إضافة نقود للدرج (رصيد/تمويل)",
};

export interface DrawerBalance {
  since: string | null;
  cashSales: number; repayments: number; totalIn: number;
  drawerExpenses: number; advances: number; wagesPaid: number; withdrawals: number; totalOut: number;
  expected: number;
}

/** What should be in the cash drawer now: the sum of the shifts' cash minus what was recorded as leaving the drawer. */
export async function drawerBalance(db: Exec): Promise<DrawerBalance> {
  const [paid] = await db.select({
    t: sql<string>`coalesce(sum(${orders.totalMillimes}), 0)`, d: sql<string | null>`min(${orders.paidBusinessDay})`,
  }).from(orders).where(and(eq(orders.status, "ok"), eq(orders.paymentType, "cash"), sql`not (${orders.flags} && array['paid_to_owner','paid_by_worker']::text[])`));
  const [rep] = await db.select({ t: sql<string>`coalesce(sum(${creditLedger.amountMillimes}), 0)` }).from(creditLedger).where(eq(creditLedger.type, "payment"));
  const [ex] = await db.select({ t: sql<string>`coalesce(sum(${expenses.amountMillimes}), 0)` }).from(expenses).where(and(eq(expenses.kind, "variable"), eq(expenses.active, true))); // owner and tablet expenses are all paid from the drawer
  const [adv] = await db.select({ t: sql<string>`coalesce(sum(${workerAdvances.amountMillimes}), 0)` }).from(workerAdvances).where(isNull(workerAdvances.cancelledAt));
  const [pay] = await db.select({ t: sql<string>`coalesce(sum(${wagePayments.amountMillimes}), 0)` }).from(wagePayments).where(isNull(wagePayments.cancelledAt));
  const [wd] = await db.select({ t: sql<string>`coalesce(sum(${drawerWithdrawals.amountMillimes}), 0)` }).from(drawerWithdrawals).where(isNull(drawerWithdrawals.cancelledAt));
  const cashSales = Number(paid.t), repayments = Number(rep.t);
  const drawerExpenses = Number(ex.t), advances = Number(adv.t), wagesPaid = Number(pay.t), withdrawals = Number(wd.t);
  const totalIn = cashSales + repayments, totalOut = drawerExpenses + advances + wagesPaid + withdrawals;
  return { since: paid.d, cashSales, repayments, totalIn, drawerExpenses, advances, wagesPaid, withdrawals, totalOut, expected: totalIn - totalOut };
}

export async function listWithdrawals(db: Exec, limit = 60) {
  return db.select().from(drawerWithdrawals).orderBy(desc(drawerWithdrawals.ts), desc(drawerWithdrawals.id)).limit(limit);
}

export async function addWithdrawal(db: Exec, amount: number, reason: string, ts: Date, note: string | null, actor: string) {
  assertInt(amount, "amount");
  if (amount <= 0) throw new Error("المبلغ يجب أن يكون أكبر من صفر");
  if (!DRAWER_REASON_AR[reason] || reason === "adjustment") throw new Error("اختر السبب");
  const s = await getSettings(db);
  const [row] = await db.insert(drawerWithdrawals).values({
    ts, businessDay: shiftInfo(ts, s.morning_start_hour, s.evening_start_hour).businessDay, amountMillimes: reason === "deposit" ? -amount : amount, reason, note, createdBy: actor,
  }).returning();
  await audit(db, actor, "drawer.withdraw", "drawer", row.id, null, row);
  return row;
}

/** You counted the drawer: whatever differs from the records is stored as a signed adjustment, so the records match reality from now on. */
export async function settleDrawer(db: Exec, counted: number, note: string | null, actor: string) {
  assertInt(counted, "counted");
  if (counted < 0) throw new Error("المبلغ غير صالح");
  const b = await drawerBalance(db);
  const diff = b.expected - counted; // positive: less money than expected
  if (diff === 0) return { diff: 0, expected: b.expected };
  const now = new Date();
  const s = await getSettings(db);
  const [row] = await db.insert(drawerWithdrawals).values({
    ts: now, businessDay: shiftInfo(now, s.morning_start_hour, s.evening_start_hour).businessDay, amountMillimes: diff, reason: "adjustment",
    note: `عدّ الدرج ${counted / 1000} د، المتوقع ${b.expected / 1000} د${note ? " — " + note : ""}`, createdBy: actor,
  }).returning();
  await audit(db, actor, "drawer.settle", "drawer", row.id, { expected: b.expected }, { counted, diff });
  return { diff, expected: b.expected };
}

export async function cancelWithdrawal(db: Exec, id: number, actor: string) {
  const [row] = await db.update(drawerWithdrawals).set({ cancelledAt: new Date() }).where(and(eq(drawerWithdrawals.id, id), isNull(drawerWithdrawals.cancelledAt))).returning();
  if (!row) throw new Error("غير موجود أو ملغى");
  await audit(db, actor, "drawer.withdraw_cancel", "drawer", id, row, null);
}
