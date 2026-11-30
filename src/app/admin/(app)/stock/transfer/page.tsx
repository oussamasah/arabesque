import Link from "next/link";
import { asc, desc, eq, inArray } from "drizzle-orm";
import { getDb } from "@/db";
import { stockItems, stockMovements } from "@/db/schema";
import { transferAction } from "@/admin/actions/main";
import { Back, Flash, PageTitle, type SP } from "@/admin/ui";
import { formatTunis, toTunisLocalInput } from "@/lib/time";
import { bigUnitLabel, formatQty, type StockKind } from "@/lib/units";

export const dynamic = "force-dynamic";

/** What you bought but kept with you ("المخزن") is invisible to the workers; hand over a quantity here when they need it. */
export default async function TransferPage({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const db = await getDb();
  const items = await db.select().from(stockItems).where(eq(stockItems.active, true)).orderBy(asc(stockItems.nameAr));
  const withReserve = items.filter((i) => i.reserveQtyBase > 0);
  const recent = await db.select({ m: stockMovements, name: stockItems.nameAr, kind: stockItems.kind }).from(stockMovements)
    .innerJoin(stockItems, eq(stockItems.id, stockMovements.stockItemId))
    .where(inArray(stockMovements.refType, ["to_cafe", "to_reserve"])).orderBy(desc(stockMovements.id)).limit(20);
  return (
    <>
      <Flash sp={sp} />
      <PageTitle title="🚚 المخزن ← المقهى" sub="ما اشتريته وأبقيته عندك لا يراه العمال ولا يدخل في جرد الشيفت. سلّمهم كمية محددة من هنا.">
        <Link href="/admin/stock" className="btn btn-ghost">← المخزون</Link>
      </PageTitle>

      <section className="card mb-4 overflow-x-auto max-w-3xl">
        <h2 className="h2 mb-2">ما في المخزن الآن</h2>
        {withReserve.length === 0 ? <p className="muted">لا شيء في المخزن. عند تسجيل شراء اكتب في «للمقهى الآن» كمية أقل من المشتراة لتبقى الباقية هنا.</p> : (
          <table className="tbl"><thead><tr><th>المادة</th><th>في المخزن</th><th>في المقهى</th></tr></thead><tbody>
            {withReserve.map((i) => (
              <tr key={i.id}><td className="font-semibold">{i.nameAr}</td><td className="num font-bold">{formatQty(i.kind as StockKind, i.reserveQtyBase)}</td><td className="num">{formatQty(i.kind as StockKind, i.qtyBase)}</td></tr>
            ))}
          </tbody></table>
        )}
      </section>

      <form action={transferAction} className="card max-w-xl space-y-3 mb-4">
        <Back value="/admin/stock/transfer" />
        <h2 className="h2">تسليم / إرجاع</h2>
        <label className="block"><span className="lbl">المادة</span>
          <select className="inp" name="stockItemId" required defaultValue="">
            <option value="">— اختر —</option>
            {items.map((i) => <option key={i.id} value={i.id}>{i.nameAr} — مخزن {formatQty(i.kind as StockKind, i.reserveQtyBase)} · مقهى {formatQty(i.kind as StockKind, i.qtyBase)} ({bigUnitLabel(i.kind as StockKind)})</option>)}
          </select></label>
        <label className="block"><span className="lbl">الكمية (بوحدة المادة: كغ / لتر / قطعة)</span><input className="inp" name="qty" inputMode="decimal" dir="ltr" required /></label>
        <div className="flex gap-4">
          <label className="flex items-center gap-2"><input type="radio" name="dir" value="to" defaultChecked /> سلّم للمقهى</label>
          <label className="flex items-center gap-2"><input type="radio" name="dir" value="back" /> أرجع للمخزن</label>
        </div>
        <label className="block"><span className="lbl">الوقت</span><input className="inp" type="datetime-local" name="ts" defaultValue={toTunisLocalInput(new Date())} /></label>
        <label className="block"><span className="lbl">ملاحظة (اختياري)</span><input className="inp" name="note" /></label>
        <button className="btn w-full">حفظ</button>
      </form>

      {recent.length > 0 && (
        <section className="card max-w-3xl overflow-x-auto">
          <h2 className="h2 mb-2">آخر التحويلات</h2>
          <table className="tbl"><thead><tr><th>الوقت</th><th>المادة</th><th>الاتجاه</th><th>الكمية</th></tr></thead><tbody>
            {recent.map(({ m, name, kind }) => (
              <tr key={m.id}><td className="num">{formatTunis(m.ts)}</td><td>{name}</td><td>{m.refType === "to_cafe" ? "إلى المقهى" : "إلى المخزن"}</td><td className="num">{formatQty(kind as StockKind, Math.abs(m.deltaBase))}</td></tr>
            ))}
          </tbody></table>
        </section>
      )}
    </>
  );
}
