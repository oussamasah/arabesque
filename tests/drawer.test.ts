import { describe, expect, it } from "vitest";
import { createTestDb } from "./helpers";
import { addWithdrawal, cancelWithdrawal, drawerBalance, settleDrawer } from "@/server/drawer";
import { addAdvance, addWorker, todayDay } from "@/server/wages";

describe("drawer", () => {
  it("expected = shifts cash minus recorded outflows; settle stores the difference; cancel restores", async () => {
    const db = await createTestDb();
    expect((await drawerBalance(db)).expected).toBe(0);
    const w = await addWorker(db, "ع", 25_000, await todayDay(db), "t");
    await addAdvance(db, w.id, 20_000, new Date(), null, "t");
    expect((await drawerBalance(db)).expected).toBe(-20_000);
    const wd = await addWithdrawal(db, 5_000, "bank", new Date(), null, "t");
    expect((await drawerBalance(db)).expected).toBe(-25_000);
    await cancelWithdrawal(db, wd.id, "t");
    expect((await drawerBalance(db)).expected).toBe(-20_000);
    const r = await settleDrawer(db, 0, null, "t");
    expect(r.diff).toBe(-20_000); // more money than expected: adjustment adds it back
    expect((await drawerBalance(db)).expected).toBe(0);
    await expect(addWithdrawal(db, 1_000, "adjustment", new Date(), null, "t")).rejects.toThrow();
  });
});
