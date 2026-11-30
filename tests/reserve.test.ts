import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import * as S from "@/db/schema";
import type { DB } from "@/db";
import { createTestDb, seedCoffee } from "./helpers";
import { recordPurchase, returnToReserve, theoreticalAt, transferToCafe } from "@/server/stock";
import { cancelMovement } from "@/server/corrections";

let db: DB;
let seed: Awaited<ReturnType<typeof seedCoffee>>;
const item = async () => (await db.select().from(S.stockItems).where(eq(S.stockItems.id, seed.coffee.id)))[0];

beforeEach(async () => {
  db = await createTestDb();
  seed = await seedCoffee(db);
});

describe("owner's reserve vs café stock", () => {
  it("a purchase hands only part to the café; the rest is reserve; transfers move it; cancel is safe", async () => {
    const base = await item();
    const r = await recordPurchase(db, { stockItemId: seed.coffee.id, qtyBase: 10_000_000, totalMillimes: 100_000, ts: new Date(), paidFrom: "owner", cafeQtyBase: 2_000_000 }, "t");
    let it = await item();
    expect(it.qtyBase - base.qtyBase).toBe(2_000_000); // workers' stock
    expect(it.reserveQtyBase).toBe(8_000_000);
    expect(await theoreticalAt(db, it.id, new Date(Date.now() + 1000))).toBe(it.qtyBase); // ledger matches the café figure
    // the full price is the expense, the average cost counts the whole purchase
    const [ex] = await db.select().from(S.expenses).where(eq(S.expenses.purchaseRef, r.movementId));
    expect(ex.amountMillimes).toBe(100_000);
    const expected = (Math.max(base.qtyBase, 0) * Number(base.costPerBase) + 100_000) / (Math.max(base.qtyBase, 0) + 10_000_000);
    expect(Number(it.costPerBase)).toBeCloseTo(expected, 8);

    await transferToCafe(db, it.id, 3_000_000, new Date(), null, "t");
    it = await item();
    expect(it.qtyBase - base.qtyBase).toBe(5_000_000);
    expect(it.reserveQtyBase).toBe(5_000_000);
    await expect(transferToCafe(db, it.id, 6_000_000, new Date(), null, "t")).rejects.toThrow(/المخزن لا يكفي/);
    // part of the purchase already left the reserve → cannot be cancelled until it comes back
    await expect(cancelMovement(db, r.movementId, "خطأ", "t")).rejects.toThrow();
    await returnToReserve(db, it.id, 3_000_000, new Date(), null, "t");
    await cancelMovement(db, r.movementId, "خطأ", "t");
    it = await item();
    expect(it.qtyBase).toBe(base.qtyBase);
    expect(it.reserveQtyBase).toBe(0);
  });

  it("default (no cafe quantity) hands everything to the café, as before", async () => {
    const base = await item();
    await recordPurchase(db, { stockItemId: seed.coffee.id, qtyBase: 1_000_000, totalMillimes: 10_000, ts: new Date(), paidFrom: "owner" }, "t");
    const it = await item();
    expect(it.qtyBase - base.qtyBase).toBe(1_000_000);
    expect(it.reserveQtyBase).toBe(0);
  });
});
