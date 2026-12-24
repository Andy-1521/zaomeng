import { dispatchTimestamp } from './dispatchCardState';

export type DispatchFilters = { q: string; by: 'order' | 'delivery'; from: string; to: string };
type Params = Pick<URLSearchParams, 'get'>;

// The dispatch desk uses the same business day on phones and on the server.
const day = 86_400_000;
export function dispatchDay(timestamp = Date.now(), offset = 0) {
  return new Date(timestamp + offset * day + 8 * 3_600_000).toISOString().slice(0, 10);
}

function validDay(value: string) {
  const date = new Date(value + 'T00:00:00Z');
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && value >= '1970-01-01' && value <= '9998-12-31'
    && Number.isFinite(date.getTime()) && date.toISOString().startsWith(value);
}

export function readDispatchFilters(params: Params): DispatchFilters {
  const q = (params.get('q') ?? '').trim().slice(0, 100);
  const from = params.get('from') ?? '', to = params.get('to') ?? '';
  if (!validDay(from) || !validDay(to) || from > to) return { q, by: 'order', from: '', to: '' };
  return { q, from, to, by: params.get('by') === 'delivery' ? 'delivery' : 'order' };
}

export function writeDispatchFilters(params: URLSearchParams, {q, by, from, to}: DispatchFilters) {
  if (q.trim()) params.set('q', q.trim()); else params.delete('q');
  if (from && to) {
    params.set('by', by);
    params.set('from', from);
    params.set('to', to);
  } else {
    for (const key of ['by', 'from', 'to']) params.delete(key);
  }
}

export function dispatchBounds({from, to}: DispatchFilters) {
  if (!from || !to) return null;
  return { start: Date.parse(from + 'T00:00:00+08:00'), end: Date.parse(to + 'T00:00:00+08:00') + day };
}

type FilterOrder = { title: string; orderNumber: string; createdAt: string; deliveredAt: string | null };
export function matchesDispatchFilters(order: FilterOrder, filters: DispatchFilters, names: (string | null | undefined)[] = []) {
  const range = dispatchBounds(filters);
  if (range) {
    const value = filters.by === 'delivery' ? order.deliveredAt : order.createdAt;
    const time = value ? dispatchTimestamp(value) : NaN;
    if (!Number.isFinite(time) || time < range.start || time >= range.end) return false;
  }
  const query = filters.q.toLowerCase();
  return !query || [order.title, order.orderNumber, ...names].some(value => value?.toLowerCase().includes(query));
}
