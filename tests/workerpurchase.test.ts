import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import * as S from "@/db/schema";
import type { DB } from "@/db";
import { createDevice, createTestDb, FakeTablet, seedCoffee } from "./helpers";
import { processPush } from "@/server/sync";
import { expectedCash } from "@/server/finance";
import { tunisLocalToUtc } from "@/lib/time";

let db: DB;
let seed: Awaited<ReturnType<typeof seedCoffee>>;
let dev: Awaited<ReturnType<typeof createDevice>>;
let tab: FakeTablet;
const at = (d: number, h: number, mi = 0) => tunisLocalToUtc(2026, 3, d, h, mi);
const NOW = at(20, 12);

beforeEach(async () => {
  db = await createTestDb();
  seed = await seedCoffee(db);
  dev = await createDevice(db);
  tab = new FakeTablet(dev.id);
});

async function push(...events: ReturnType<FakeTablet["event"]>[]) {
  const [d] = await db.select().from(S.devices).where(eq(S.devices.id, dev.id));
  return processPush(db, d, events, NOW);
}

describe("purchases made by the worker with the shift cash", () => {
  it("a listed material adds stock + a drawer expense; a free item is a drawer expense; the Owner gets alerts; cash expectation drops", async () => {
    const before = (await db.select().from(S.stockItems).where(eq(S.stockItems.id, seed.water.id)))[0].qtyBase;
    const r = await push(
      tab.purchase({ item_id: seed.water.id, qty_milli: 6000, amount_millimes: 3000 }, at(20, 10)),
      tab.purchase({ label: "نقل", amount_millimes: 2000 }, at(20, 10, 30)),
    );
    expect(r.acked).toHaveLength(2);
    const after = (await db.select().from(S.stockItems).where(eq(S.stockItems.id, seed.water.id)))[0].qtyBase;
    expect(after - before).toBe(6); // piece item: 6 pieces
    const ex = await db.select().from(S.expenses);
    expect(ex.filter((e) => e.paidFrom === "drawer").map((e) => e.amountMillimes).sort()).toEqual([2000, 3000]);
    expect((await db.select().from(S.alerts)).filter((a) => a.type === "worker_purchase")).toHaveLength(2);
    const cash = await expectedCash(db, "2026-03-20", "morning");
    expect(cash.drawerExpenses).toBe(5000);
  });

  it("rejects an unknown material without losing the event", async () => {
    const r = await push(tab.purchase({ item_id: 9999, qty_milli: 1000, amount_millimes: 1000 }, at(20, 10)));
    expect(r.rejected).toHaveLength(1);
    expect(await db.select().from(S.syncEvents)).toHaveLength(1);
  });
});
