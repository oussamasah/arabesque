import Link from "next/link";
import { after } from "next/server";
import { and, desc, eq, isNull } from "drizzle-orm";
import { getDb } from "@/db";
import { alerts, devices } from "@/db/schema";
import { profitSummary, shiftRows, type ProfitSummary } from "@/server/finance";
import { drawerBalance } from "@/server/drawer";
import { runPeriodicChecks } from "@/server/checks";
import { getSettings } from "@/server/settings";
import { Flash, Money, PageTitle, RiskDot, Stat, type SP } from "@/admin/ui";
import { formatTunis, monthEnd, monthStart, shiftInfo, SHIFT_AR, weekStart, addDays } from "@/lib/time";
import { ALERT_TYPE_AR } from "@/server/audit";

export const dynamic = "force-dynamic";

function Summary({ rows }: { rows: { title: string; s: ProfitSummary }[] }) {
  return (
    <section className="mb-5">
      <div className="grid md:grid-cols-3 gap-3">
        {rows.map(({ title, s }) => {
          const expenses = s.cogs + s.otherVariable + s.fixedProrated + s.wages;
          return (
            <div key={title} className="card">
              <h2 className="h2 mb-2">{title} <span className="muted text-sm font-normal">({s.from}{s.from !== s.to ? ` → ${s.to}` : ""})</span></h2>
              <dl className="space-y-2">
                <div className="flex justify-between items-baseline"><dt>💰 المبيعات <span className="muted text-xs">(كاش + سداد كريدي)</span></dt><dd className="text-xl font-black"><Money m={s.revenueCash} /></dd></div>
                <div className="flex justify-between items-baseline"><dt>🧾 المصاريف <span className="muted text-xs">(مواد مستهلكة + أجور + ثابتة + أخرى)</span></dt><dd className="text-xl font-black"><Money m={expenses} /></dd></div>
                <div className={`flex justify-between items-baseline border-t pt-2 ${s.profitConsumption >= 0 ? "text-green-700" : "text-red-700"}`}><dt className="font-bold">📈 الربح</dt><dd className="text-2xl font-black"><Money m={s.profitConsumption} /></dd></div>
              </dl>
              <p className="muted text-xs mt-2">المواد المستهلكة = تكلفة ما بعتَه فقط. اشتريتَ مواد بـ <Money m={s.purchases} /> (ما لم يُستهلك يبقى مخزوناً وليس خسارة).</p>
              <p className="muted text-xs mt-1">وخارج الحساب: تذاكر <Money m={s.ticketValue} /> ({s.ticketOrders} طلب) · غير مدفوع <Money m={s.unpaidValue} /> ({s.unpaidCount})</p>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function Cards({ title, s }: { title: string; s: ProfitSummary }) {
  return (
    <section className="mb-5">
      <h2 className="h2 mb-2">{title} <span className="muted text-sm font-normal">({s.from}{s.from !== s.to ? ` → ${s.to}` : ""})</span></h2>
      <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-9 gap-3">
        <Stat label="كاش مقبوض (مبيعات)" value={<Money m={s.salesCash} />} hint={<>+ سداد كريدي <Money m={s.creditRepayments} /></>} />
        <Stat label="تذاكر" value={<Money m={s.ticketValue} />} hint={`${s.ticketOrders} طلب`} />
        <Stat label="المشتريات + متغيرة" value={<Money m={s.purchases + s.otherVariable} />} hint={<>مشتريات <Money m={s.purchases} /></>} />
        <Stat label="ثابتة (موزعة)" value={<Money m={s.fixedProrated} />} hint={<>أجور العمال <Money m={s.wages} /></>} />
        <Stat label="الربح (نقدي)" value={<Money m={s.profitCash} />} tone={s.profitCash >= 0 ? "good" : "bad"} hint="الإيراد − المشتريات − المصاريف" />
        <Stat label="الربح (استهلاك)" value={<Money m={s.profitConsumption} />} tone={s.profitConsumption >= 0 ? "good" : "bad"} hint="الإيراد − تكلفة المبيع − المصاريف" />
        <Stat label="مجاني (تكلفة)" value={<Money m={s.freeGiveawaysCost} />} tone="warn" />
        <Stat label="كريدي غير مسدد" value={<Money m={s.creditOutstanding} />} hint={`${s.ordersCount} طلب · ${s.voidCount} ملغى · ${s.pendingCount} للمراجعة`} />
        <Stat label="غير مدفوعة" value={<Money m={s.unpaidValue} />} tone={s.unpaidCount ? "warn" : undefined} hint={<>{s.unpaidCount} طلب{s.unpaidLossValue ? <> · خرج دون دفع <Money m={s.unpaidLossValue} /></> : null}</>} />
      </div>
    </section>
  );
}

export default async function Dashboard({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const db = await getDb();
  // periodic checks run after the page is sent (and at most every 10 minutes), so the dashboard opens fast
  const g = globalThis as { __cafeChecksAt?: number };
  if (!g.__cafeChecksAt || Date.now() - g.__cafeChecksAt > 10 * 60_000) {
    g.__cafeChecksAt = Date.now();
    after(() => runPeriodicChecks(db).catch((e) => console.error("checks", e)));
  }
  const s = await getSettings(db);
  const today = shiftInfo(new Date(), s.morning_start_hour, s.evening_start_hour).businessDay;
  const [d, w, m] = await Promise.all([
    profitSummary(db, today, today),
    profitSummary(db, weekStart(today), today),
    profitSummary(db, monthStart(today), monthEnd(today) < today ? monthEnd(today) : today),
  ]);
  const rows = await shiftRows(db, addDays(today, -1), today);
  const dr = await drawerBalance(db);
  const open = await db.select().from(alerts).where(and(isNull(alerts.acknowledgedAt), isNull(alerts.resolvedAt))).orderBy(desc(alerts.ts)).limit(12);
  const devs = await db.select().from(devices).where(eq(devices.status, "active"));
  return (
    <>
      <Flash sp={sp} />
      <PageTitle title="لوحة القيادة" sub={`يوم العمل الحالي: ${today} — الشيفت الحالي: ${SHIFT_AR[shiftInfo(new Date(), s.morning_start_hour, s.evening_start_hour).shift]}`}>
        <Link href="/admin/orders/new" className="btn btn-ghost">+ طلب يدوي</Link>
        <Link href="/admin/stock/count" className="btn">جرد / تسليم شيفت</Link>
      </PageTitle>
      <section className="card mb-5 border-2 border-[var(--brand)]">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="h2">💵 كم يجب أن يكون في الدرج الآن؟ <span className="muted text-sm font-normal">(مجموع كاش الشيفتات − ما خرج)</span></h2>
          <div className={`text-3xl font-black ${dr.expected >= 0 ? "text-green-700" : "text-red-700"}`}><Money m={dr.expected} /></div>
        </div>
        <p className="muted text-sm mt-1">عدّ الدرج وطابقه أو سجّل ما سحبتَه منه: <Link className="underline font-bold" href="/admin/drawer">صفحة الدرج</Link></p>
      </section>
      <Summary rows={[{ title: "اليوم", s: d }, { title: "هذا الأسبوع", s: w }, { title: "هذا الشهر", s: m }]} />
      <details className="mb-5">
        <summary className="cursor-pointer font-semibold mb-2">تفاصيل أكثر (الربح بالاستهلاك، المجاني، الكريدي…)</summary>
        <Cards title="اليوم" s={d} />
        <Cards title="هذا الأسبوع" s={w} />
        <Cards title="هذا الشهر" s={m} />
      </details>

      <div className="grid xl:grid-cols-3 gap-4">
        <section className="card xl:col-span-2 overflow-x-auto">
          <h2 className="h2 mb-2">الشيفتات (أمس واليوم)</h2>
          <table className="tbl">
            <thead><tr><th>اليوم</th><th>الشيفت</th><th>المسؤول</th><th>طلبات</th><th>مجموع الطلبات</th><th>كاش</th><th>تذاكر (عدد · قيمة)</th><th>غير مدفوع</th><th>ملغاة</th><th>الهامش المستعمل</th><th>فرق الكاش</th><th>الحالة</th><th></th></tr></thead>
            <tbody>
              {rows.length === 0 && <tr><td colSpan={13} className="muted text-center">لا نشاط بعد</td></tr>}
              {rows.map((r) => (
                <tr key={r.businessDay + r.shift}>
                  <td className="num">{r.businessDay}</td><td>{SHIFT_AR[r.shift]}</td><td>{r.worker}</td>
                  <td className="num">{r.orders}</td><td><Money m={r.totalValue} /></td><td className="font-bold"><Money m={r.cashValue} /></td><td className="num">{r.ticketOrders} · <Money m={r.ticketValue} /></td><td>{r.unpaid ? <span className="badge badge-yellow">{r.unpaid} · <Money m={r.owedByWorker} /></span> : "—"}</td>
                  <td className="num">{r.voids}</td><td className="num">{r.marginUsedAvg === null ? "—" : `${r.marginUsedAvg}%`}</td>
                  <td>{r.cashVariance === null ? <span className="muted">لم يُعد</span> : <Money m={r.cashVariance} />}</td>
                  <td><RiskDot color={r.color} /></td><td><a className="underline text-sm" target="_blank" href={`/admin/print/shift?day=${r.businessDay}&shift=${r.shift}`}>🖨️ الطلبات</a> <a className="underline text-sm" target="_blank" href={`/admin/print/shift?day=${r.businessDay}&shift=${r.shift}&view=stock`}>🖨️ المخزون</a></td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
        <section className="card">
          <div className="flex justify-between items-center mb-2"><h2 className="h2">التنبيهات المفتوحة</h2><Link href="/admin/alerts" className="text-sm underline">الكل</Link></div>
          {open.length === 0 ? <p className="muted">لا توجد تنبيهات ✓</p> : (
            <ul className="space-y-2 text-sm">
              {open.map((a) => (
                <li key={a.id} className="border-b pb-2">
                  <span className={`badge ${a.severity === "critical" ? "badge-red" : a.severity === "warn" ? "badge-yellow" : "badge-blue"}`}>{ALERT_TYPE_AR[a.type] ?? a.type}</span>
                  <div className="mt-1">{a.message}</div>
                  <div className="muted text-xs num">{formatTunis(a.ts)}</div>
                </li>
              ))}
            </ul>
          )}
          <h2 className="h2 mt-4 mb-2">الأجهزة</h2>
          {devs.length === 0 ? <p className="muted text-sm">لا يوجد جهاز مربوط. <Link href="/admin/devices" className="underline">ربط تابلت</Link></p> : (
            <ul className="text-sm space-y-1">
              {devs.map((dv) => (
                <li key={dv.id} className="flex justify-between"><span className="font-bold">{dv.name}</span><span className="muted num">آخر مزامنة {formatTunis(dv.lastSyncAt)}{dv.pendingReported ? ` · في الانتظار ${dv.pendingReported}` : ""}</span></li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </>
  );
}
