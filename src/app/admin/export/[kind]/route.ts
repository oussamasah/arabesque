import { and, asc, eq, gte, lte } from "drizzle-orm";
import { getDb } from "@/db";
import { expenses, orders, stockCounts, stockItems } from "@/db/schema";
import { getAdmin } from "@/server/auth";
import { audit } from "@/server/audit";
import { creditAging, dailyRecette, expenseDetail, monthlyReport, orderLinesFor, productStats, shiftRows } from "@/server/finance";
import { addDays, eachDay, formatTunis, monthStart, shiftInfo } from "@/lib/time";
import { getSettings } from "@/server/settings";
import { buildXlsx, type Sheet } from "@/lib/xlsx";

export const dynamic = "force-dynamic";

const dt = (m: number | string | null | undefined) => (m === null || m === undefined ? "" : (Number(m) / 1000).toFixed(3));

function csv(rows: (string | number | null | undefined)[][]): string {
  const esc = (v: string | number | null | undefined) => {
    const s = v === null || v === undefined ? "" : String(v);
    // neutralise spreadsheet formula injection
    const safe = /^[=+\-@\t\r]/.test(s) && !/^-?\d/.test(s) ? `'${s}` : s;
    return /[",\n;]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  return "﻿sep=,\r\n" + rows.map((r) => r.map(esc).join(",")).join("\r\n");
}

export async function GET(req: Request, { params }: { params: Promise<{ kind: string }> }) {
  const admin = await getAdmin();
  if (!admin) return new Response("unauthorized", { status: 401 });
  const { kind } = await params;
  const url = new URL(req.url);
  const from = url.searchParams.get("from") ?? "2000-01-01";
  const to = url.searchParams.get("to") ?? "2999-12-31";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return new Response("bad range", { status: 400 });
  const db = await getDb();
  let rows: (string | number | null | undefined)[][] = [];
  if (kind === "orders") {
    const os = await db.select().from(orders).where(and(gte(orders.businessDay, from), lte(orders.businessDay, to))).orderBy(asc(orders.effectiveTs));
    const lines = await orderLinesFor(db, os.map((o) => o.id));
    rows = [["order", "time_tunis", "business_day", "shift", "status", "payment", "total_dt", "cost_dt", "items", "flags"]];
    for (const o of os) rows.push([o.orderLabel, formatTunis(o.effectiveTs, true), o.businessDay, o.shift, o.status, o.paymentType, dt(o.totalMillimes), dt(o.costMillimes), lines.filter((l) => l.orderId === o.id).map((l) => `${l.name} x${l.qty}`).join(" | "), o.flags.join(" ")]);
  } else if (kind === "products") {
    rows = [["product", "units", "paid", "free", "credit", "revenue_dt", "cost_dt", "profit_dt", "price_dt", "unit_cost_dt", "unit_margin_dt", "loss_making"]];
    for (const p of await productStats(db, from, to)) rows.push([p.name, p.units, p.paidUnits, p.freeUnits, p.creditUnits, dt(p.revenue), dt(p.cost), dt(p.profit), dt(p.currentPrice), dt(p.currentUnitCost), dt(p.unitMargin), p.lossMaking ? "yes" : ""]);
  } else if (kind === "shifts") {
    rows = [["business_day", "shift", "worker", "orders", "voids", "ticket_orders", "cash_sales_dt", "margin_used_avg", "margin_used_max", "cash_variance_dt", "ticket_mismatch", "risk", "color"]];
    for (const r of await shiftRows(db, from, to)) rows.push([r.businessDay, r.shift, r.worker, r.orders, r.voids, r.ticketOrders, dt(r.salesCash), r.marginUsedAvg, r.marginUsedMax, dt(r.cashVariance), r.ticketMismatch === null ? "" : r.ticketMismatch ? "yes" : "no", r.risk, r.color]);
  } else if (kind === "counts") {
    const cs = await db.select({ c: stockCounts, name: stockItems.nameAr }).from(stockCounts).innerJoin(stockItems, eq(stockItems.id, stockCounts.stockItemId))
      .where(and(gte(stockCounts.businessDay, from), lte(stockCounts.businessDay, to))).orderBy(asc(stockCounts.ts));
    rows = [["time_tunis", "item", "handover", "business_day", "evaluated_shift", "theoretical_base", "counted_base", "variance_base", "units_sold", "expected_surplus_base", "margin_used_pct", "value_dt", "counted_by"]];
    for (const { c, name } of cs) rows.push([formatTunis(c.ts), name, c.handover, c.businessDay, c.evaluatedShift, c.theoreticalBase, c.countedBase, c.varianceBase, c.unitsSold, c.expectedSurplusBase, c.marginUsedPct, dt(c.valueMillimes), c.countedBy]);
  } else if (kind === "expenses") {
    const es = await db.select().from(expenses).where(and(gte(expenses.startDay, from), lte(expenses.startDay, to))).orderBy(asc(expenses.startDay));
    rows = [["day", "kind", "category", "label", "amount_dt", "recurrence", "end_day", "purchase", "paid_from", "paid_at", "invoice", "active"]];
    for (const e of es) rows.push([e.startDay, e.kind, e.category, e.label, dt(e.amountMillimes), e.recurrence, e.endDay, e.isPurchase ? "yes" : "", e.paidFrom, formatTunis(e.paidAt), e.invoiceRef, e.active ? "yes" : "no"]);
  } else if (kind === "credit") {
    rows = [["customer", "phone", "balance_dt", "oldest_unpaid_day", "age_days", "remaining_tickets"]];
    for (const c of await creditAging(db, to)) rows.push([c.name, c.phone, dt(c.balance), c.oldestUnpaidDay, c.ageDays, c.remainingTickets]);
  } else if (kind === "recette") {
    const st = await getSettings(db);
    const today = shiftInfo(new Date(), st.morning_start_hour, st.evening_start_hour).businessDay;
    const f = url.searchParams.get("from") ?? monthStart(today);
    const t = url.searchParams.get("to") ?? today;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(f) || !/^\d{4}-\d{2}-\d{2}$/.test(t) || f > t || eachDay(f, t).length > 1100) return new Response("bad range", { status: 400 });
    const n = (m: number) => Math.round(m) / 1000;
    const fr = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;
    const days = await dailyRecette(db, f, t);
    // Days without any recorded takings (before the system started, no sale, or still to come in the range) are estimated from history:
    // the average Matin / Soir of the SAME WEEKDAY (an empty Thursday takes the real Thursdays), else the overall average.
    const yesterday = addDays(today, -1);
    const withEstimate = url.searchParams.get("estimate") !== "0";
    const hist = (await dailyRecette(db, addDays(yesterday, -1100), yesterday)).filter((d) => d.total > 0);
    const DAYS_FR = ["dimanche", "lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi"];
    const dow = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay();
    const avg = (xs: { morning: number; evening: number }[]) => ({ morning: Math.round(xs.reduce((a, d) => a + d.morning, 0) / xs.length), evening: Math.round(xs.reduce((a, d) => a + d.evening, 0) / xs.length) });
    const guess = (day: string): { morning: number; evening: number; src: string } | null => {
      const same = hist.filter((d) => dow(d.day) === dow(day));
      if (same.length) return { ...avg(same), src: `moyenne des ${same.length} ${DAYS_FR[dow(day)]}(s) réel(s)` };
      return hist.length ? { ...avg(hist), src: "moyenne générale" } : null;
    };
    const rowsOut = days.map((d) => {
      const g = withEstimate && d.total === 0 ? guess(d.day) : null;
      return g ? { day: d.day, est: true, src: d.day > today ? `prévision : ${g.src}` : g.src, morning: g.morning, evening: g.evening, total: g.morning + g.evening } : { day: d.day, est: false, src: "", morning: d.morning, evening: d.evening, total: d.total };
    });
    const sum = (rs: typeof rowsOut, k: "morning" | "evening" | "total") => n(rs.reduce((a, d) => a + d[k], 0));
    const real = rowsOut.filter((r) => !r.est && r.total > 0), estimated = rowsOut.filter((r) => r.est);
    const head = withEstimate ? ["Date", "Recette Matin", "Recette Soir", "Total", "Type", "Base de l'estimation"] : ["Date", "Recette Matin", "Recette Soir", "Total"];
    const sheet: (string | number)[][] = [head,
      ...rowsOut.map((d) => [fr(d.day), n(d.morning), n(d.evening), n(d.total), ...(withEstimate ? [d.est ? "Estimé" : d.total > 0 ? "Réel" : "", d.src] : [])]),
      ["Total", sum(rowsOut, "morning"), sum(rowsOut, "evening"), sum(rowsOut, "total")]];
    const sheets: Sheet[] = [{ name: "Recettes", rows: sheet, boldRows: [0, sheet.length - 1], widths: [14, 16, 16, 14, 10, 34], rtl: false }];
    if (withEstimate) {
      sheets.push({
        name: "Résumé", rtl: false, boldRows: [0], widths: [26, 10, 16, 16, 14],
        rows: [
          ["", "Jours", "Recette Matin", "Recette Soir", "Total"],
          ["Réel", real.length, sum(real, "morning"), sum(real, "evening"), sum(real, "total")],
          ["Estimé", estimated.length, sum(estimated, "morning"), sum(estimated, "evening"), sum(estimated, "total")],
          ["Total général", rowsOut.length, sum(rowsOut, "morning"), sum(rowsOut, "evening"), sum(rowsOut, "total")],
          [],
          ["Estimation : moyenne des recettes réelles du même jour de la semaine (sinon moyenne générale)."],
        ],
      });
    }
    const file = buildXlsx(sheets);
    await audit(db, admin.email, "export.xlsx", "export", kind, null, { from: f, to: t });
    return new Response(file as unknown as BodyInit, {
      headers: { "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "content-disposition": `attachment; filename="recettes_${f}_${t}.xlsx"`, "cache-control": "no-store" },
    });
  } else if (kind === "monthly") {
    const st = await getSettings(db);
    const upTo = url.searchParams.get("to") ?? addDays(shiftInfo(new Date(), st.morning_start_hour, st.evening_start_hour).businessDay, -1);
    const all = await monthlyReport(db, upTo, url.searchParams.get("from") ?? undefined);
    const n = (m: number) => Math.round(m) / 1000;
    const head = ["الشهر", "أيام", "كاش صباحية", "كاش مسائية", "سداد كريدي", "ما أنتجنا (المجموع)", "مواد أساسية", "الأجور", "ما صرفنا قبل الثابتة", "الربح / الخسارة قبل الثابتة", "ثابتة (إيجار، STEG، SONEDE، CNSS…)", "ما صرفنا بعد الثابتة", "الربح / الخسارة بعد الثابتة"];
    const line = (r: (typeof all)[number]) => [r.month, r.days, n(r.morning), n(r.evening), n(r.repayments), n(r.totalCash), n(r.materials), n(r.wages), n(r.spentBefore), n(r.profitBefore), n(r.fixedTotal), n(r.spent), n(r.profit)];
    const sheet1: (string | number)[][] = [head, ...all.map(line)];
    if (all.length > 1) {
      const t = (f: (r: (typeof all)[number]) => number) => n(all.reduce((a, r) => a + f(r), 0));
      sheet1.push(["المجموع", all.reduce((a, r) => a + r.days, 0), t((r) => r.morning), t((r) => r.evening), t((r) => r.repayments), t((r) => r.totalCash), t((r) => r.materials), t((r) => r.wages), t((r) => r.spentBefore), t((r) => r.profitBefore), t((r) => r.fixedTotal), t((r) => r.spent), t((r) => r.profit)]);
    }
    const det = (await expenseDetail(db, all)).filter((d) => d.group === "purchase" || d.group === "other");
    const sheet2: (string | number)[][] = [["المادة", ...all.map((r) => r.month), "المجموع"], ...det.map((d) => [d.name, ...all.map((r) => n(d.byMonth[r.month] ?? 0)), n(d.total)])];
    const file = buildXlsx([
      { name: "الحصيلة", rows: sheet1, boldRows: [0, ...(all.length > 1 ? [sheet1.length - 1] : [])], widths: [12, 8, 14, 14, 14, 18, 16, 14, 18, 22, 24, 18, 20] },
      { name: "تفاصيل المواد", rows: sheet2, widths: [26, ...all.map(() => 14), 14] },
    ]);
    await audit(db, admin.email, "export.xlsx", "export", kind, null, { from, to: upTo });
    return new Response(file as unknown as BodyInit, {
      headers: { "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "content-disposition": 'attachment; filename="monthly.xlsx"', "cache-control": "no-store" },
    });
  } else {
    return new Response("unknown export", { status: 404 });
  }
  await audit(db, admin.email, "export.csv", "export", kind, null, { from, to });
  return new Response(csv(rows), {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${kind}_${from}_${to}.csv"`, "cache-control": "no-store" },
  });
}
