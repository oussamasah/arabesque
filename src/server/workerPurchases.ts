import { eq } from "drizzle-orm";
import { expenses, stockItems } from "@/db/schema";
import type { Exec } from "@/db";
import { raiseAlert } from "./audit";
import { getSettings } from "./settings";
import { recordPurchase } from "./stock";
import { bigToBase, formatQty, type StockKind } from "@/lib/units";
import { formatDT } from "@/lib/money";
import { shiftInfo } from "@/lib/time";
import type { PurchaseCreatePayload } from "@/lib/canonical";

export class PurchaseRejected extends Error {
  constructor(public code: string, message: string) { super(message); }
}

/**
 * Something the worker bought with the shift cash (tablet event "purchase.create").
 * A material from the list → a real purchase (stock +, drawer expense, average cost); a free item → a drawer expense only.
 * Either way the money leaves the shift drawer (expected cash goes down) and the Owner gets an alert to review it.
 */
export async function recordWorkerPurchase(db: Exec, pl: PurchaseCreatePayload, at: Date, deviceName: string, ref: string, actor: string) {
  const s = await getSettings(db);
  const info = shiftInfo(at, s.morning_start_hour, s.evening_start_hour);
  let what: string;
  if (pl.item_id) {
    const [it] = await db.select().from(stockItems).where(eq(stockItems.id, pl.item_id));
    if (!it || it.deletedAt) throw new PurchaseRejected("unknown_item", "مادة غير موجودة");
    if (!pl.qty_milli || pl.qty_milli <= 0) throw new PurchaseRejected("bad_qty", "الكمية مطلوبة");
    const kind = it.kind as StockKind;
    const qty = pl.qty_milli / 1000;
    const qtyBase = bigToBase(kind, kind === "piece" ? Math.round(qty) : qty);
    await recordPurchase(db, {
      stockItemId: it.id, qtyBase, totalMillimes: pl.amount_millimes, ts: at, paidFrom: "drawer", paidAt: at,
      invoiceRef: ref, note: `اشتراه العامل من كاش الشيفت (${deviceName})`,
    }, actor);
    what = `${it.nameAr} ${formatQty(kind, qtyBase)}`;
  } else {
    const label = (pl.label ?? "").trim();
    if (!label) throw new PurchaseRejected("bad_label", "اسم الشراء مطلوب");
    await db.insert(expenses).values({
      kind: "variable", category: "مشتريات العامل", label: `${label} (من كاش الشيفت)`, amountMillimes: pl.amount_millimes, recurrence: "once",
      startDay: info.businessDay, endDay: info.businessDay, isPurchase: false, paidFrom: "drawer", paidAt: at, invoiceRef: ref, createdBy: actor,
    });
    what = label;
  }
  await raiseAlert(db, {
    severity: "info", type: "worker_purchase", ref: `purchase:${ref}`, ...info,
    message: `العامل (${deviceName}) اشترى من كاش الشيفت: ${what} — ${formatDT(pl.amount_millimes)}`,
  });
}
