import { useEffect, useRef, useState } from 'react';
import type { MarketAdminStats } from '@/storage/database/marketManager';
import { marketPresetRange, marketRangeError, marketTrendToday, type MarketPurchaseTrendData, type MarketTrendRange } from '@/lib/marketTrendRange';
import styles from './AdminWorkspace.module.css';
import chart from './MarketPurchaseTrend.module.css';

type Props = { days: MarketAdminStats['dailyPurchases'] };
const presets = [ ['today', '今日'], ['week', '近 7 天'], ['month', '近 30 天'], ['thisMonth', '本月'] ] as const;

export default function MarketPurchaseTrend({ days }: Props) {
  const [data, setData] = useState<MarketPurchaseTrendData>(() => ({ startDate: days[0].date, endDate: days[days.length - 1].date, interval: 'day', periods: days }));
  const [draft, setDraft] = useState<MarketTrendRange>({ startDate: data.startDate, endDate: data.endDate });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const today = marketTrendToday();

  async function apply(range: MarketTrendRange) {
    request.current?.abort();
    const invalid = marketRangeError(range, marketTrendToday());
    setError(invalid);
    setDraft(range);
    if (invalid || (range.startDate === data.startDate && range.endDate === data.endDate)) {
      setBusy(false);
      return;
    }
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    try {
      const params = new URLSearchParams({ view: 'trend', ...range });
      const response = await fetch(`/api/market/stats?${params}`, { signal: controller.signal, cache: 'no-store' });
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error();
      if (!controller.signal.aborted) setData(result.data);
    } catch {
      if (!controller.signal.aborted) setError('成交趋势读取失败，请重新查询');
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  const periods = data.periods;
  const total = periods.reduce((sum, p) => sum + p.purchases, 0);
  const peak = Math.max(1, ...periods.map(p => p.purchases));
  const ceiling = peak === 1 ? 1 : Math.ceil(peak / 2) * 2;
  const ticks = ceiling === 1 ? [1, 0] : [ceiling, ceiling / 2, 0];
  const labelCount = Math.min(data.interval === 'month' ? 4 : 7, periods.length);
  const labels = new Set(Array.from({ length: labelCount }, (_, i) => Math.round(i * (periods.length - 1) / Math.max(1, labelCount - 1))));
  const points = periods.map((p, index) => ({ ...p, x: periods.length === 1 ? 50 : index * 100 / (periods.length - 1), y: 100 - p.purchases * 100 / ceiling }));
  const monthly = data.interval === 'month';
  const periodText = (date: string) => monthly ? date.slice(0, 7) : date;
  return (
    <section className={styles.surface} aria-labelledby="market-purchase-trend-title">
      <header className={styles.panelHead}><h2 id="market-purchase-trend-title">成交趋势</h2><span>北京时间</span></header>
      <div className={chart.body}>
        <div className={chart.tools}>
          <div className={chart.presets} role="group" aria-label="快捷日期">
            {presets.map(([key, label]) => {
              const range = marketPresetRange(key, today);
              return <button type="button" key={key} aria-pressed={range.startDate === data.startDate && range.endDate === data.endDate} onClick={() => void apply(range)}>{label}</button>;
            })}
          </div>
          <form className={chart.range} noValidate onSubmit={e => { e.preventDefault(); void apply(draft); }}>
            <label>开始日期<input type="date" max={today} value={draft.startDate} onChange={e => { setError(''); setDraft({ ...draft, startDate: e.target.value }); }} /></label>
            <label>结束日期<input type="date" max={today} value={draft.endDate} onChange={e => { setError(''); setDraft({ ...draft, endDate: e.target.value }); }} /></label>
            <button type="submit">查询</button>
          </form>
        </div>
        {error && <p role="alert" className={chart.error}>{error}</p>}
        <div className={chart.summaryRow} aria-live="polite">
          <p className={chart.summary}>期间成交 <strong>{total.toLocaleString('zh-CN')}</strong> 单</p>
          <span>{busy ? '正在查询…' : `${data.startDate} 至 ${data.endDate} · ${monthly ? '按月汇总' : '按日统计'}`}</span>
        </div>
        <div className={chart.graph} aria-hidden="true">
          <div className={chart.axis}>
            {ticks.map(tick => <span key={tick} style={{ top: `${100 - tick * 100 / ceiling}%` }}>{tick}</span>)}
          </div>
          <div className={chart.plot}>
            {ticks.map(tick => <i key={tick} className={chart.guide} style={{ top: `${100 - tick * 100 / ceiling}%` }} />)}
            <svg viewBox="0 0 100 100" preserveAspectRatio="none" focusable="false">
              <polyline points={points.map(p => `${p.x},${p.y}`).join(' ')} fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
            </svg>
            {points.map((p, i) => labels.has(i) && (
              <div key={p.date} className={chart.dot} style={{ left: `${p.x}%`, top: `${p.y}%` }}>
                <span className={chart.value}>{p.purchases}</span>
              </div>
            ))}
            {points.map((p, i) => labels.has(i) && <span key={p.date} className={chart.date} style={{ left: `${p.x}%` }}>{monthly ? periodText(p.date) : p.date.slice(5).replace('-', '/')}</span>)}
          </div>
        </div>
        <details className={chart.details} key={`${data.startDate}/${data.endDate}`}>
          <summary>{monthly ? '每月成交明细' : '每日成交明细'}</summary>
          <div className={chart.tableScroll}>
            <table><caption className="sr-only">{data.startDate} 至 {data.endDate}成交明细（北京时间）</caption>
              <thead><tr><th scope="col">{monthly ? '月份' : '日期'}</th><th scope="col">成交单量</th></tr></thead>
              <tbody>{periods.map(p => <tr key={p.date}><th scope="row">{periodText(p.date)}</th><td>{p.purchases}</td></tr>)}</tbody>
            </table>
          </div>
        </details>
      </div>
    </section>
  );
}
