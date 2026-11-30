"use server";
/** All admin mutations (Owner only, password + 2FA, audited, transactional). */
import { and, eq, inArray, isNull } from "drizzle-orm";
import { alerts, orders, stockItems, stockMovements } from "@/db/schema";
import { run } from "@/admin/act";
import { createProduct, saveRecipe, setPrice, updateProduct, type RecipeLineInput } from "@/server/catalog";
import {
  createStockItem, recordCount, recordExplainedLoss, recordPurchase, updateStockItem, type Handover,
} from "@/server/stock";
import {
  createCustomer, deleteSheet, issueSheet, recordCreditAdjustment, recordRepayment, updateCustomer, updateSheet, updateTicketNote, voidTicket,
} from "@/server/tickets";
import { adminPayOrder, approveOrder, createManualOrder, markOrderUnpaidLoss, voidOrder } from "@/server/orders";
import { createExpense, deactivateExpense, endFixedExpense, recordCashCount, setRoster } from "@/server/finance";
import { createPairingCode, revokeDevice } from "@/server/devices";
import { DEFAULT_SETTINGS, getSettings, setSetting, type Settings } from "@/server/settings";
import { audit } from "@/server/audit";
import { buildDailyReport, runPeriodicChecks, sendTelegram } from "@/server/checks";
import { bigToBase, smallToBase, yieldToNominalBase, yieldToRealBase, type StockKind } from "@/lib/units";
import { addDays, shiftInfo, type Shift } from "@/lib/time";
import { roundHalfUp } from "@/lib/money";

// ---------------------------------------------------------------- products
export async function saveProductAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => {
    const id = f.optInt("id");
    const input = { nameAr: f.str("nameAr", true), nameFr: f.opt("nameFr"), category: f.opt("category"), color: f.opt("color"), image: f.opt("image"), sortOrder: f.int("sortOrder", 0), active: f.bool("active") };
    if (id) { await updateProduct(db, id, input, actor); return; }
    const p = await createProduct(db, { ...input, active: true }, actor);
    const price = f.optMoney("price");
    if (price !== null) await setPrice(db, p.id, price, new Date(), actor);
    // resold item (water, soda...): create a stock item with the same name so it appears in the purchase list, 1 piece per sale
    if (f.bool("createStock")) {
      const it = await createStockItem(db, { nameAr: input.nameAr, kind: "piece", minQtyBase: 0 }, actor);
      await saveRecipe(db, p.id, [{ stockItemId: it.id, qtyBase: 1, realQtyBase: 1 }], new Date(), actor);
    }
    return `/admin/products/${p.id}`;
  });
}

export async function setPriceAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => {
    await setPrice(db, f.int("productId"), f.money("price"), f.time("effectiveFrom"), actor);
  }, "تم تسجيل السعر الجديد ✓");
}

/**
 * Recipe editor: each line is entered either as "units per kg/L" (accounted & real yields, e.g. 80 & 90 cups/kg)
 * or as a quantity per unit in g / ml / pieces. The server converts to base units. Saving = new version.
 */
export async function saveRecipeAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => {
    const productId = f.int("productId");
    const ids = f.all("line_item");
    const modes = f.all("line_mode");
    const noms = f.all("line_nominal");
    const reals = f.all("line_real");
    const items = await db.select().from(stockItems);
    const lines: RecipeLineInput[] = [];
    ids.forEach((sid, i) => {
      if (!sid) return;
      const it = items.find((x) => x.id === Number(sid));
      if (!it) throw new Error("مادة غير موجودة");
      const kind = it.kind as StockKind;
      const nom = (noms[i] ?? "").trim(), real = (reals[i] ?? "").trim();
      if (!nom) throw new Error(`الكمية مطلوبة لـ "${it.nameAr}"`);
      let qtyBase: number, realQtyBase: number;
      if (kind === "piece") {
        qtyBase = Number(nom);
        if (!Number.isInteger(qtyBase) || qtyBase <= 0) throw new Error(`"${it.nameAr}": عدد قطع صحيح مطلوب`);
        realQtyBase = qtyBase;
      } else if (modes[i] === "yield") {
        const n = Number(nom.replace(",", ".")), r = Number((real || nom).replace(",", "."));
        if (r < n) throw new Error(`"${it.nameAr}": الإنتاج الحقيقي لا يمكن أن يكون أقل من المحسوب`);
        qtyBase = yieldToNominalBase(kind, n);
        realQtyBase = yieldToRealBase(kind, r);
      } else {
        qtyBase = smallToBase(kind, nom);
        realQtyBase = real ? roundHalfUp(Number(real.replace(",", ".")) * (kind === "weight" ? 1000 : 1), 3) : qtyBase;
      }
      if (realQtyBase > qtyBase) realQtyBase = qtyBase;
      lines.push({ stockItemId: it.id, qtyBase, realQtyBase });
    });
    await saveRecipe(db, productId, lines, f.time("effectiveFrom"), actor);
  }, "تم حفظ نسخة جديدة من الوصفة ✓");
}

// ---------------------------------------------------------------- stock
export async function saveStockItemAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => {
    const id = f.optInt("id");
    const kind = (f.str("kind") || "weight") as StockKind;
    const minRaw = f.str("min");
    if (id) {
      const [it] = await db.select().from(stockItems).where(eq(stockItems.id, id));
      await updateStockItem(db, id, { nameAr: f.str("nameAr", true), minQtyBase: minRaw ? bigToBase(it.kind as StockKind, minRaw) : 0, active: f.bool("active") }, actor);
      return;
    }
    const it = await createStockItem(db, { nameAr: f.str("nameAr", true), kind, minQtyBase: minRaw ? bigToBase(kind, minRaw) : 0 }, actor);
    const opening = f.str("openingQty");
    if (opening) {
      await recordPurchase(db, { stockItemId: it.id, qtyBase: bigToBase(kind, opening), totalMillimes: f.optMoney("openingValue") ?? 0, ts: new Date(), paidFrom: "owner", opening: true, note: "مخزون افتتاحي" }, actor);
    }
    return `/admin/stock/${it.id}`;
  });
}

export async function purchaseAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => {
    const [it] = await db.select().from(stockItems).where(eq(stockItems.id, f.int("stockItemId")));
    if (!it) throw new Error("مادة غير موجودة");
    const paidFrom = f.str("paidFrom") === "drawer" ? "drawer" : "owner";
    const ts = f.time("ts");
    await recordPurchase(db, {
      stockItemId: it.id, qtyBase: bigToBase(it.kind as StockKind, f.str("qty", true)), totalMillimes: f.money("total"),
      ts, paidFrom, paidAt: paidFrom === "drawer" ? (f.str("paidAt") ? f.time("paidAt") : ts) : null,
      invoiceRef: f.opt("invoiceRef"), note: f.opt("note"), opening: f.bool("opening"),
    }, actor);
  }, "تم تسجيل الشراء ✓");
}

export async function lossAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => {
    const [it] = await db.select().from(stockItems).where(eq(stockItems.id, f.int("stockItemId")));
    if (!it) throw new Error("مادة غير موجودة");
    const type = f.str("type") === "staff_consumption" ? "staff_consumption" : "waste";
    const unit = f.str("unit");
    const kind = it.kind as StockKind;
    const qty = unit === "small" ? smallToBase(kind, f.str("qty", true)) : bigToBase(kind, f.str("qty", true));
    await recordExplainedLoss(db, type, it.id, qty, f.time("ts"), f.str("note", true), actor);
  });
}

export async function countAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => {
    const items = await db.select().from(stockItems).where(eq(stockItems.active, true));
    const entries = [];
    for (const it of items) {
      const v = f.str(`count_${it.id}`);
      if (v === "") continue;
      entries.push({ stockItemId: it.id, countedBase: bigToBase(it.kind as StockKind, v) });
    }
    if (!entries.length) throw new Error("أدخل كمية مادة واحدة على الأقل");
    const ts = f.time("ts");
    // "auto": pick the handover from the count time (around evening start = morning handover, around morning start = evening handover)
    let handover = (f.str("handoverOverride") || f.str("handover", true)) as Handover | "auto";
    if (handover === "auto") {
      const st = await getSettings(db);
      const h = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Tunis", hour: "2-digit", hourCycle: "h23" }).format(ts));
      const near = (x: number) => Math.min(Math.abs(h - x), 24 - Math.abs(h - x)) <= 2;
      handover = near(st.evening_start_hour) ? "morning_to_evening" : near(st.morning_start_hour) ? "evening_to_morning" : "unannounced";
    }
    const rows = await recordCount(db, { ts, handover, entries, countedBy: f.opt("countedBy"), note: f.opt("note") }, actor);
    return `/admin/stock/count?done=${rows.map((r) => r.id).join(",")}`;
  }, "تم تسجيل الجرد ✓");
}

// ---------------------------------------------------------------- tickets & customers
export async function saveCustomerAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => {
    const id = f.optInt("id");
    const input = { name: f.str("name", true), phone: f.opt("phone"), note: f.opt("note"), lowTicketsThreshold: f.optInt("lowTicketsThreshold") };
    if (id) { await updateCustomer(db, id, { ...input, active: f.bool("active") }, actor); return; }
    const c = await createCustomer(db, input, actor);
    return `/admin/customers/${c.id}`;
  });
}

export async function issueSheetAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => {
    const s = await issueSheet(db, { customerId: f.int("customerId"), type: f.str("type") === "credit" ? "credit" : "free", count: f.int("count"), maxAmountMillimes: f.optMoney("cap"), note: f.opt("note") }, actor);
    return `/admin/tickets?printed=${s.id}`;
  }, "تم إصدار ورقة التذاكر ✓");
}

export async function voidTicketAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => { await voidTicket(db, f.str("ticketId", true), f.str("reason") || "إلغاء", actor); }, "تم إلغاء التذكرة ✓");
}

export async function updateSheetAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => {
    await updateSheet(db, f.int("sheetId"), { note: f.opt("note"), type: f.str("type") === "credit" ? "credit" : "free", maxAmountMillimes: f.optMoney("cap"), count: f.int("count") }, actor);
  }, "تم حفظ تعديل الورقة ✓");
}

export async function deleteSheetAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => { await deleteSheet(db, f.int("sheetId"), actor); return "/admin/tickets"; }, "تم حذف الورقة وإلغاء تذاكرها غير المستعملة ✓");
}

export async function updateTicketNoteAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => { await updateTicketNote(db, f.str("ticketId", true), f.opt("note"), actor); }, "تم حفظ الملاحظة ✓");
}

export async function repaymentAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => { await recordRepayment(db, f.int("customerId"), f.money("amount"), f.time("ts"), f.opt("note"), actor); }, "تم تسجيل السداد ✓");
}

export async function creditAdjustAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => { await recordCreditAdjustment(db, f.int("customerId"), f.money("amount"), f.str("note", true), actor); });
}

// ---------------------------------------------------------------- orders
/** Delete (= cancel) one order from its page; the owner then returns to the list where deleted orders are hidden. */
export async function voidOrderAction(fd: FormData) {
  await run(fd, async ({ db, actor, ip, f }) => {
    const id = f.str("orderId", true);
    const [o] = await db.select({ day: orders.businessDay }).from(orders).where(eq(orders.id, id));
    await voidOrder(db, id, f.str("reason") || "حذف من الإدارة", actor, ip, { quiet: true });
    return `/admin/orders?day=${o?.day ?? "all"}`;
  }, "تم حذف الطلب ✓");
}

/** Delete several orders at once from the orders list (each one is cancelled and audited). */
export async function deleteOrdersAction(fd: FormData) {
  await run(fd, async ({ db, actor, ip, f }) => {
    const ids = [...new Set(f.all("ids").filter((x) => /^[0-9a-f-]{36}$/i.test(x)))];
    if (!ids.length) throw new Error("اختر طلباً واحداً على الأقل");
    const reason = f.str("reason") || "حذف من الإدارة";
    const rows = await db.select({ id: orders.id, status: orders.status }).from(orders).where(inArray(orders.id, ids));
    let n = 0;
    for (const r of rows) {
      if (r.status === "void") continue;
      await voidOrder(db, r.id, reason, actor, ip, { quiet: true });
      n++;
    }
    if (!n) throw new Error("الطلبات المختارة محذوفة مسبقاً");
  }, "تم حذف الطلبات ✓");
}

export async function approveOrderAction(fd: FormData) {
  await run(fd, async ({ db, actor, ip, f }) => { await approveOrder(db, f.str("orderId", true), f.str("note"), actor, ip); }, "تمت الموافقة ✓");
}

export async function manualOrderAction(fd: FormData) {
  await run(fd, async ({ db, actor, ip, f }) => {
    const items: { product_id: number; qty: number }[] = [];
    for (const [k, v] of f.raw().entries()) {
      if (k.startsWith("qty_") && String(v).trim() && Number(v) > 0) items.push({ product_id: Number(k.slice(4)), qty: Number(v) });
    }
    if (!items.length) throw new Error("أضف منتجاً واحداً على الأقل");
    const pm = f.str("payment");
    const payment = pm === "ticket" ? "ticket" : pm === "later" ? "later" : "cash";
    const res = await createManualOrder(db, { items, payment, ticketCode: f.opt("ticketCode"), at: f.time("at"), note: f.opt("note"), tableRef: f.opt("tableRef") }, actor, ip);
    return `/admin/orders/${res.id}`;
  }, "تم تسجيل الطلب اليدوي ✓");
}

// ---------------------------------------------------------------- shifts, cash, expenses
export async function rosterAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => {
    const day = f.str("day", true);
    await setRoster(db, day, "morning", f.str("morning"), actor);
    await setRoster(db, day, "evening", f.str("evening"), actor);
  });
}

export async function defaultWorkersAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => {
    const before = await getSettings(db);
    await setSetting(db, "default_worker_morning", f.str("morning"));
    await setSetting(db, "default_worker_evening", f.str("evening"));
    await audit(db, actor, "settings.default_workers", "settings", null, { m: before.default_worker_morning, e: before.default_worker_evening }, { m: f.str("morning"), e: f.str("evening") });
  });
}

export async function cashCountAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => {
    const ts = f.time("ts");
    await recordCashCount(db, {
      ts, businessDay: f.str("day", true), shift: (f.str("shift") === "evening" ? "evening" : "morning") as Shift,
      countedCashMillimes: f.money("counted"), ticketsInDrawer: f.int("tickets", 0), countedBy: f.opt("countedBy"), note: f.opt("note"),
    }, actor);
  }, "تم تسجيل عدّ الكاش ✓");
}

export async function expenseAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => {
    const kind = f.str("kind") === "fixed" ? "fixed" : "variable";
    const s = await getSettings(db);
    const paidFrom = kind === "variable" && f.str("paidFrom") === "drawer" ? "drawer" : "owner";
    const paidAt = f.str("paidAt") ? f.time("paidAt") : paidFrom === "drawer" ? new Date() : null;
    const startDay = kind === "fixed" ? f.str("startDay", true) : f.str("startDay") || shiftInfo(paidAt ?? new Date(), s.morning_start_hour, s.evening_start_hour).businessDay;
    await createExpense(db, {
      kind, category: f.str("category"), label: f.str("label", true), amountMillimes: f.money("amount"),
      startDay, endDay: f.opt("endDay"), paidFrom, paidAt, invoiceRef: f.opt("invoiceRef"),
    }, actor);
  });
}

export async function expenseDeactivateAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => { await deactivateExpense(db, f.int("id"), actor); }, "تم إيقاف المصروف ✓");
}

export async function expenseEndAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => { await endFixedExpense(db, f.int("id"), f.str("endDay", true), actor); });
}

// ---------------------------------------------------------------- alerts, devices, settings
export async function ackAlertAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => {
    const id = f.optInt("id");
    if (id) await db.update(alerts).set({ acknowledgedBy: actor, acknowledgedAt: new Date() }).where(eq(alerts.id, id));
    else await db.update(alerts).set({ acknowledgedBy: actor, acknowledgedAt: new Date() }).where(and(isNull(alerts.acknowledgedAt), isNull(alerts.resolvedAt)));
    await audit(db, actor, "alert.ack", "alert", id ?? "all", null, null);
  }, "تم ✓");
}

export async function pairCodeAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => {
    const r = await createPairingCode(db, f.str("name") || "T1", actor);
    return `/admin/devices?code=${r.code}&name=${r.name}&exp=${r.expiresAt.getTime()}`;
  }, "تم إنشاء رمز الربط ✓");
}

export async function revokeDeviceAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => { await revokeDevice(db, f.str("id", true), actor); }, "تم إلغاء ربط الجهاز ✓");
}

const NUM_KEYS: (keyof Settings)[] = [
  "morning_start_hour", "evening_start_hour", "max_offline_hours", "future_tolerance_min", "low_tickets_threshold",
  "consumption_window_days", "reorder_days_ahead", "device_silent_hours", "unpaid_alert_hours", "margin_critical_pct", "margin_warn_pct",
  "margin_warn_consecutive", "void_spike_count", "risk_yellow_at", "risk_red_at",
];

export async function settingsAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => {
    const before = await getSettings(db);
    const after: Partial<Settings> = {};
    after.business_name = f.str("business_name") || DEFAULT_SETTINGS.business_name;
    for (const k of NUM_KEYS) (after as Record<string, number>)[k] = f.int(k, before[k] as number);
    if (after.morning_start_hour! < 0 || after.morning_start_hour! > 23 || after.evening_start_hour! <= after.morning_start_hour! || after.evening_start_hour! > 23) {
      throw new Error("ساعات الشيفت غير صالحة (الصباح < المساء، بين 0 و 23)");
    }
    after.clock_skew_threshold_ms = f.int("clock_skew_threshold_s", before.clock_skew_threshold_ms / 1000) * 1000;
    after.variance_value_critical_millimes = f.money("variance_value_critical");
    after.busy_hours = f.str("busy_hours").split(/[,\s]+/).filter(Boolean).map(Number).filter((h) => Number.isInteger(h) && h >= 0 && h <= 23);
    after.tablet_show_prices = f.bool("tablet_show_prices");
    after.telegram_chat_id = f.str("telegram_chat_id");
    after.report_email = f.str("report_email");
    const rw = { ...before.risk_weights };
    for (const k of Object.keys(rw) as (keyof typeof rw)[]) rw[k] = f.int(`rw_${k}`, rw[k]);
    after.risk_weights = rw;
    for (const [k, v] of Object.entries(after)) await setSetting(db, k as keyof Settings, v);
    await audit(db, actor, "settings.update", "settings", null, before, after);
  });
}

export async function testReportAction(fd: FormData) {
  await run(fd, async ({ db }) => {
    const s = await getSettings(db);
    const day = addDays(shiftInfo(new Date(), s.morning_start_hour, s.evening_start_hour).businessDay, 0);
    await sendTelegram(s.telegram_chat_id, await buildDailyReport(db, day));
  }, "تم إرسال التقرير إلى تيليغرام ✓");
}

export async function runChecksAction(fd: FormData) {
  await run(fd, async ({ db }) => { await runPeriodicChecks(db); }, "تم الفحص ✓");
}

export async function adminPayAction(fd: FormData) {
  await run(fd, async ({ db, actor, ip, f }) => {
    const to = f.str("paidTo");
    await adminPayOrder(db, f.str("orderId", true), f.time("at"), to === "owner" ? "owner" : to === "worker" ? "worker" : "drawer", actor, ip);
  }, "تم تسجيل الدفع ✓");
}

export async function unpaidLossAction(fd: FormData) {
  await run(fd, async ({ db, actor, ip, f }) => { await markOrderUnpaidLoss(db, f.str("orderId", true), f.str("reason", true), actor, ip); }, "تم التسجيل كغير مدفوع ✓");
}

/** A supplier invoice with one or more items (simple purchase page). */
export async function purchaseInvoiceAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => {
    const items = await db.select().from(stockItems);
    const drawer = f.bool("fromDrawer");
    const ts = f.str("ts") ? f.time("ts") : new Date();
    const invoiceRef = f.opt("invoiceRef");
    if (drawer && !invoiceRef) throw new Error("دُفع من الدرج: رقم الفاتورة مطلوب");
    let n = 0;
    for (let i = 0; i < 12; i++) {
      const id = f.str(`item_${i}`), qty = f.str(`qty_${i}`), total = f.str(`total_${i}`);
      if (!id && !qty && !total) continue;
      const it = items.find((x) => x.id === Number(id));
      if (!it) throw new Error(`السطر ${i + 1}: اختر المادة`);
      if (!qty) throw new Error(`"${it.nameAr}": الكمية مطلوبة`);
      if (!total) throw new Error(`"${it.nameAr}": السعر مطلوب`);
      const qtyBase = bigToBase(it.kind as StockKind, qty);
      const cafe = f.str(`cafe_${i}`);
      await recordPurchase(db, {
        stockItemId: it.id, qtyBase, totalMillimes: f.money(`total_${i}`),
        ts, paidFrom: drawer ? "drawer" : "owner", paidAt: drawer ? ts : null, invoiceRef, note: f.opt("note"),
        cafeQtyBase: cafe ? bigToBase(it.kind as StockKind, cafe) : qtyBase,
      }, actor);
      n++;
    }
    if (!n) throw new Error("أضف مادة واحدة على الأقل");
    return "/admin/stock";
  }, "تم تسجيل الشراء ✓");
}

/** One-time opening stock: what is physically in the café now (no expense is created). */
export async function openingStockAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => {
    const items = await db.select().from(stockItems).where(eq(stockItems.active, true));
    let n = 0;
    for (const it of items) {
      const qty = f.str(`qty_${it.id}`);
      if (!qty) continue;
      const qtyBase = bigToBase(it.kind as StockKind, qty);
      if (qtyBase <= 0) continue;
      await recordPurchase(db, {
        stockItemId: it.id, qtyBase, totalMillimes: f.optMoney(`value_${it.id}`) ?? 0, ts: new Date(),
        paidFrom: "owner", opening: true, note: "مخزون افتتاحي",
      }, actor);
      n++;
    }
    if (!n) throw new Error("أدخل كمية مادة واحدة على الأقل");
    return "/admin/stock";
  }, "تم إدخال المخزون الافتتاحي ✓");
}

// ---------------------------------------------------------------- corrections (cancel / edit / soft delete, all audited)
import {
  cancelCashCount, cancelMovement, cancelStockCount, deleteCustomer, deleteProduct, deleteStockItem, editOrderItems,
  updateExpense, voidPrice,
} from "@/server/corrections";

export async function cancelMovementAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => { await cancelMovement(db, f.int("id"), f.str("reason", true), actor); }, "تم الإلغاء ✓");
}

export async function editPurchaseAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => {
    const id = f.int("id");
    const [m] = await db.select().from(stockMovements).where(eq(stockMovements.id, id));
    if (!m || m.type !== "purchase") throw new Error("شراء غير موجود");
    const [it] = await db.select().from(stockItems).where(eq(stockItems.id, m.stockItemId));
    const drawer = f.bool("fromDrawer");
    const ts = f.str("ts") ? f.time("ts") : m.ts;
    const invoiceRef = f.opt("invoiceRef");
    if (drawer && !invoiceRef) throw new Error("دُفع من الدرج: رقم الفاتورة مطلوب");
    await cancelMovement(db, id, "تعديل الشراء", actor);
    const qtyBase = bigToBase(it.kind as StockKind, f.str("qty", true));
    const cafe = f.str("cafe");
    await recordPurchase(db, {
      stockItemId: it.id, qtyBase, totalMillimes: f.money("total"),
      ts, paidFrom: drawer ? "drawer" : "owner", paidAt: drawer ? ts : null, invoiceRef, note: f.opt("note"),
      cafeQtyBase: cafe ? bigToBase(it.kind as StockKind, cafe) : qtyBase,
    }, actor);
    return "/admin/stock/purchase";
  }, "تم تعديل الشراء ✓");
}

export async function cancelStockCountAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => { await cancelStockCount(db, f.int("id"), f.str("reason", true), actor); }, "تم إلغاء الجرد ✓");
}

export async function cancelCashCountAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => { await cancelCashCount(db, f.int("id"), f.str("reason", true), actor); }, "تم إلغاء عدّ الكاش ✓");
}

export async function updateExpenseAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => {
    await updateExpense(db, f.int("id"), {
      category: f.str("category"), label: f.str("label", true), amountMillimes: f.money("amount"),
      startDay: f.str("startDay"), endDay: f.opt("endDay"), invoiceRef: f.opt("invoiceRef"),
    }, actor);
  });
}

export async function voidPriceAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => { await voidPrice(db, f.int("id"), actor); }, "تم حذف السعر ✓");
}

export async function editOrderAction(fd: FormData) {
  await run(fd, async ({ db, actor, ip, f }) => {
    const items: { product_id: number; qty: number }[] = [];
    for (const [k, v] of f.raw().entries()) {
      if (k.startsWith("qty_") && String(v).trim() && Number(v) > 0) items.push({ product_id: Number(k.slice(4)), qty: Number(v) });
    }
    const r = await editOrderItems(db, f.str("orderId", true), items, actor, ip);
    return `/admin/orders/${r.id}`;
  }, "تم تعديل الطلب ✓");
}

export async function deleteProductAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => { await deleteProduct(db, f.int("id"), actor); return "/admin/products"; }, "تم حذف المنتج ✓");
}

export async function deleteStockItemAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => { await deleteStockItem(db, f.int("id"), actor); return "/admin/stock"; }, "تم حذف المادة ✓");
}

export async function deleteCustomerAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => { await deleteCustomer(db, f.int("id"), actor); return "/admin/customers"; }, "تم حذف الزبون ✓");
}

// ---------------------------------------------------------------- wages
import { addAdvance, addWorker, cancelAdvance, cancelPayment, payWage, setAttendance, updateWorker } from "@/server/wages";
import { weekStart as weekMonday } from "@/lib/time";

export async function addWorkerAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => {
    await addWorker(db, f.str("nameAr", true), f.money("wage"), f.str("startDay") || shiftInfo(new Date(), 6, 15).businessDay, actor);
  }, "تمت إضافة العامل ✓");
}

export async function updateWorkerAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => {
    await updateWorker(db, f.int("id"), { nameAr: f.str("nameAr"), wage: f.money("wage"), endDay: f.opt("endDay") }, actor);
  }, "تم تعديل العامل ✓");
}

export async function attendanceAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => {
    const entries: { workerId: number; day: string; halves: number }[] = [];
    for (const [k, v] of f.raw().entries()) {
      const m = /^att_(\d+)_(\d{4}-\d{2}-\d{2})$/.exec(k);
      if (m) entries.push({ workerId: Number(m[1]), day: m[2], halves: Number(v) });
    }
    await setAttendance(db, entries, actor);
  }, "تم حفظ الحضور ✓");
}

export async function advanceAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => { await addAdvance(db, f.int("workerId"), f.money("amount"), f.time("ts"), f.opt("note"), actor); }, "تم تسجيل التسبقة ✓");
}

export async function cancelAdvanceAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => { await cancelAdvance(db, f.int("id"), actor); }, "تم إلغاء التسبقة ✓");
}

export async function payWageAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => { await payWage(db, f.int("workerId"), f.money("amount"), weekMonday(f.str("week", true)), f.time("ts"), f.opt("note"), actor); }, "تم تسجيل الدفع ✓");
}

export async function cancelPaymentAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => { await cancelPayment(db, f.int("id"), actor); }, "تم إلغاء الدفعة ✓");
}

// ---------------------------------------------------------------- reserve (Owner's storage) <-> cafe
import { returnToReserve, transferToCafe } from "@/server/stock";

export async function transferAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => {
    const [it] = await db.select().from(stockItems).where(eq(stockItems.id, f.int("stockItemId")));
    if (!it) throw new Error("مادة غير موجودة");
    const qty = bigToBase(it.kind as StockKind, f.str("qty", true));
    if (f.str("dir") === "back") await returnToReserve(db, it.id, qty, f.time("ts"), f.opt("note"), actor);
    else await transferToCafe(db, it.id, qty, f.time("ts"), f.opt("note"), actor);
  }, "تم ✓");
}

// ---------------------------------------------------------------- cash drawer
import { addWithdrawal, cancelWithdrawal, settleDrawer } from "@/server/drawer";

export async function withdrawAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => { await addWithdrawal(db, f.money("amount"), f.str("reason", true), f.str("ts") ? f.time("ts") : new Date(), f.opt("note"), actor); }, "تم تسجيل السحب ✓");
}

export async function settleDrawerAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => { await settleDrawer(db, f.money("counted"), f.opt("note"), actor); }, "تمت التسوية ✓ الدرج مطابق الآن");
}

export async function cancelWithdrawalAction(fd: FormData) {
  await run(fd, async ({ db, actor, f }) => { await cancelWithdrawal(db, f.int("id"), actor); }, "تم الإلغاء ✓");
}
