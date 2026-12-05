import type { MarketAdminStats } from '@/storage/database/marketManager';
import styles from './AdminWorkspace.module.css';
import chart from './MarketPurchaseTrend.module.css';

type Props = { days: MarketAdminStats['dailyPurchases'] };

export default function MarketPurchaseTrend({ days }: Props) {
  const total = days.reduce((sum, day) => sum + day.purchases, 0);
  const peak = Math.max(1, ...days.map(day => day.purchases));
  const ceiling = peak === 1 ? 1 : Math.ceil(peak / 2) * 2;
  const ticks = ceiling === 1 ? [1, 0] : [ceiling, ceiling / 2, 0];
  const points = days.map((day, index) => ({
    ...day,
    x: index * 100 / (days.length - 1),
    y: 100 - day.purchases * 100 / ceiling,
  }));
  return (
    <section className={styles.surface} aria-labelledby="market-purchase-trend-title">
      <header className={styles.panelHead}>
        <h2 id="market-purchase-trend-title">成交趋势</h2>
        <span>近 7 天 · 北京时间</span>
      </header>
      <div className={chart.body}>
        <p className={chart.summary}>期间成交 <strong>{total.toLocaleString('zh-CN')}</strong> 单</p>
        <div className={chart.graph} aria-hidden="true">
          <div className={chart.axis}>
            {ticks.map(tick => <span key={tick} style={{ top: `${100 - tick * 100 / ceiling}%` }}>{tick}</span>)}
          </div>
          <div className={chart.plot}>
            {ticks.map(tick => <i key={tick} className={chart.guide} style={{ top: `${100 - tick * 100 / ceiling}%` }} />)}
            <svg viewBox="0 0 100 100" preserveAspectRatio="none" focusable="false">
              <polyline points={points.map(p => `${p.x},${p.y}`).join(' ')} fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
            </svg>
            {points.map(point => (
              <div key={point.date} className={chart.dot} style={{ left: `${point.x}%`, top: `${point.y}%` }}>
                <span className={chart.value}>{point.purchases}</span>
              </div>
            ))}
            {points.map(point => <span key={point.date} className={chart.date} style={{ left: `${point.x}%` }}>{point.date.slice(5).replace('-', '/')}</span>)}
          </div>
        </div>
        <table className="sr-only">
          <caption>近 7 天每日成交单量（北京时间）</caption>
          <thead><tr><th scope="col">日期</th><th scope="col">成交单量</th></tr></thead>
          <tbody>{days.map(day => <tr key={day.date}><th scope="row">{day.date}</th><td>{day.purchases}</td></tr>)}</tbody>
        </table>
      </div>
    </section>
  );
}
