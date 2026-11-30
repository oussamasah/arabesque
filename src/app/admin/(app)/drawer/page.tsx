import Link from "next/link";
import { getDb } from "@/db";
import { drawerBalance, listWithdrawals, DRAWER_REASON_AR } from "@/server/drawer";
import { cancelWithdrawalAction, settleDrawerAction, withdrawAction } from "@/admin/actions/main";
import { Back, CancelForm, Flash, Money, PageTitle, type SP } from "@/admin/ui";
import { formatTunis, toTunisLocalInput } from "@/lib/time";

export const dynamic = "force-dynamic";

export default async function DrawerPage({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const db = await getDb();
  const b = await drawerBalance(db);
  const list = await listWithdrawals(db);
  return (
    <>
      <Flash sp={sp} />
      <PageTitle title="💵 الدرج (النقد)" sub="الدرج = مجموع كاش الشيفتات − ما خرج منه. سجّل ما تأخذه، ثم طابقه مع العدّ الفعلي.">
        <Link href="/admin/shifts" className="btn btn-ghost">الشيفتات والكاش</Link>
      </PageTitle>

      <section className="card mb-4 border-2 border-[var(--brand)]">
        <div className="muted text-sm">المتوقع في الدرج الآن (منذ {b.since ?? "—"})</div>
        <div className={`text-4xl font-black ${b.expected >= 0 ? "text-green-700" : "text-red-700"}`}><Money m={b.expected} /></div>
        <div className="grid sm:grid-cols-2 gap-x-8 gap-y-1 text-sm mt-3">
          <dl className="space-y-1">
            <div className="flex justify-between"><dt>＋ مجموع كاش الشيفتات</dt><dd><Money m={b.cashSales} /></dd></div>
            <div className="flex justify-between"><dt>＋ سداد كريدي</dt><dd><Money m={b.repayments} /></dd></div>
          </dl>
          <dl className="space-y-1">
            <div className="flex justify-between"><dt>− مصاريف ومشتريات</dt><dd><Money m={b.drawerExpenses} /></dd></div>
            <div className="flex justify-between"><dt>− تسبقات وأجور للعمال</dt><dd><Money m={b.advances + b.wagesPaid} /></dd></div>
            <div className="flex justify-between"><dt>− سحوبات وتسويات مسجَّلة</dt><dd><Money m={b.withdrawals} /></dd></div>
          </dl>
        </div>
        <p className="muted text-xs mt-2">كل المصاريف المسجَّلة (مشتريات المالك ومشتريات الشيفتات) والتسبقات تُخصم من الدرج. المصاريف الثابتة لا تُخصم إلا عند تسجيل دفعها هنا كسحب.</p>
      </section>

      <div className="grid md:grid-cols-2 gap-4 mb-4">
        <form action={settleDrawerAction} className="card space-y-3">
          <Back value="/admin/drawer" />
          <h2 className="h2">① مطابقة بعد العدّ</h2>
          <p className="muted text-sm">عُدّ كل النقود في الدرج الآن واكتب المبلغ. الفرق عن المتوقع يُسجَّل كتسوية واضحة في السجل (ولا يمسّ الطلبات ولا المبيعات)، فيصبح الدرج مطابقاً ويبدأ العدّ التالي من هنا.</p>
          <label className="block"><span className="lbl">المبلغ الموجود فعلاً (DT)</span><input className="inp text-2xl" name="counted" inputMode="decimal" dir="ltr" required placeholder="مثال 764" /></label>
          <label className="block"><span className="lbl">ملاحظة (اختياري)</span><input className="inp" name="note" /></label>
          <button className="btn w-full">سجّل العدّ وطابق</button>
        </form>

        <form action={withdrawAction} className="card space-y-3">
          <Back value="/admin/drawer" />
          <h2 className="h2">② سحب من الدرج / إضافة له</h2>
          <p className="muted text-sm">كلما أخذتَ نقداً من الدرج سجّله هنا حتى لا يظهر فرق.</p>
          <label className="block"><span className="lbl">المبلغ (DT)</span><input className="inp" name="amount" inputMode="decimal" dir="ltr" required /></label>
          <label className="block"><span className="lbl">السبب</span>
            <select className="inp" name="reason" defaultValue="owner">
              {Object.entries(DRAWER_REASON_AR).filter(([k]) => k !== "adjustment").map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select></label>
          <label className="block"><span className="lbl">الوقت</span><input className="inp" type="datetime-local" name="ts" defaultValue={toTunisLocalInput(new Date())} /></label>
          <label className="block"><span className="lbl">ملاحظة</span><input className="inp" name="note" /></label>
          <button className="btn w-full">حفظ السحب</button>
        </form>
      </div>

      <section className="card overflow-x-auto">
        <h2 className="h2 mb-2">آخر السحوبات والتسويات</h2>
        <table className="tbl"><thead><tr><th>الوقت</th><th>السبب</th><th>المبلغ</th><th>ملاحظة</th><th></th></tr></thead><tbody>
          {list.length === 0 && <tr><td colSpan={5} className="muted text-center">لا شيء بعد</td></tr>}
          {list.map((w) => (
            <tr key={w.id} className={w.cancelledAt ? "opacity-50" : ""}>
              <td className="num">{formatTunis(w.ts)}</td><td>{DRAWER_REASON_AR[w.reason] ?? w.reason}</td><td><Money m={w.amountMillimes} /></td><td className="text-xs">{w.note}</td>
              <td>{w.cancelledAt ? <span className="badge badge-gray">ملغى</span> : <CancelForm action={cancelWithdrawalAction} back="/admin/drawer" id={w.id} withReason={false} />}</td>
            </tr>
          ))}
        </tbody></table>
      </section>
    </>
  );
}
