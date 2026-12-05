export type MarketTrendRange = { startDate: string; endDate: string };
export type MarketPurchaseTrendData = MarketTrendRange & {
  interval: 'day' | 'month';
  periods: { date: string; purchases: number }[];
};

export const trendDayMs = 86400_000;
export const beijingOffsetMs = 8 * 3600_000;

export function marketTrendToday(now = new Date()) {
  return new Date(now.getTime() + beijingOffsetMs).toISOString().slice(0, 10);
}

export function marketPresetRange(preset: 'today' | 'week' | 'month' | 'thisMonth', today: string): MarketTrendRange {
  const days = preset === 'week' ? 7 : preset === 'month' ? 30 : 1;
  const startDate = preset === 'thisMonth' ? `${today.slice(0, 7)}-01`
    : new Date(Date.parse(today) - (days - 1) * trendDayMs).toISOString().slice(0, 10);
  return { startDate, endDate: today };
}

export function marketRangeError({ startDate, endDate }: MarketTrendRange, today: string) {
  for (const date of [startDate, endDate]) {
    const time = Date.parse(date);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== date) {
      return '请选择有效的开始和结束日期';
    }
  }
  if (endDate < startDate) return '结束日期应在开始日期当天或之后';
  if (endDate > today) return '结束日期不能晚于北京时间今天';
  return '';
}
