import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import * as S from "@/db/schema";
import { createDevice, createTestDb, FakeTablet, seedCoffee } from "./helpers";
import { processPush } from "@/server/sync";
import { dailyRecette, expenseDetail, monthlyReport, monthlyTable } from "@/server/finance";
import { tunisLocalToUtc } from "@/lib/time";

const at = (d: number, h: number) => tunisLocalToUtc(2026, 3, d, h, 0);

describe("monthly table", () => {
  it("is empty without data, then splits cash by shift per month up to the given day", async () => {
    const db = await createTestDb();
    expect(await monthlyTable(db, "2026-03-31")).toEqual([]);
    const seed = await seedCoffee(db);
    const dev = await createDevice(db);
    const tab = new FakeTablet(dev.id);
    const [d] = await db.select().from(S.devices).where(eq(S.devices.id, dev.id));
    await processPush(db, d, [
      tab.event([{ product_id: seed.pCoffee.id, qty: 2 }], { at: at(10, 9), payment: "cash" }),
      tab.event([{ product_id: seed.pCoffee.id, qty: 1 }], { at: at(11, 18), payment: "cash" }),
      tab.event([{ product_id: seed.pCoffee.id, qty: 1 }], { at: at(25, 18), payment: "cash" }),
    ], at(25, 23));
    const rows = await monthlyTable(db, "2026-03-20");
    expect(rows).toHaveLength(1);
    expect(rows[0].month).toBe("2026-03");
    expect(rows[0].morning).toBeGreaterThan(0);
    expect(rows[0].evening).toBeGreaterThan(0);
    expect(rows[0].totalCash).toBe(rows[0].morning + rows[0].evening);
    const det = await expenseDetail(db, rows);
    expect(det.some((d) => d.group === "wages") || det.length === 0).toBe(true);
    expect(rows[0].morning).toBe(2 * rows[0].evening); // 2 coffees in the morning, 1 in the evening; the 25th is after the cut-off
    // date range: only the 10th (the morning order), then only the 11th (the evening order)
    const d10 = await monthlyReport(db, "2026-03-10", "2026-03-10");
    expect([d10[0].days, d10[0].morning, d10[0].evening]).toEqual([1, rows[0].morning, 0]);
    const d11 = await monthlyReport(db, "2026-03-11", "2026-03-11");
    expect([d11[0].days, d11[0].morning, d11[0].evening]).toEqual([1, 0, rows[0].evening]);
    // fixed charges: the whole monthly amount, even if it started mid-month and only one day is shown
    await db.insert(S.expenses).values({ kind: "fixed", category: "c", label: "loyer,steg", amountMillimes: 5_500_000, recurrence: "monthly", startDay: "2026-03-23" });
    const [one] = await monthlyReport(db, "2026-03-10", "2026-03-10");
    expect(one.fixedTotal).toBe(5_500_000);
    expect(one.profit).toBe(one.profitBefore - 5_500_000);
    // daily recette: every day listed, shifts split, the 25th outside the range is left out
    const rec = await dailyRecette(db, "2026-03-09", "2026-03-12");
    expect(rec.map((r) => r.day)).toEqual(["2026-03-09", "2026-03-10", "2026-03-11", "2026-03-12"]);
    expect([rec[0].total, rec[1].evening, rec[2].morning, rec[3].total]).toEqual([0, 0, 0, 0]);
    expect(rec[1].morning).toBe(rows[0].morning);
    expect(rec[2].evening).toBe(rows[0].evening);
    expect(rec[1].total).toBe(rec[1].morning + rec[1].evening);
  });
});
