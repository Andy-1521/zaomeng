"use client";

import { CalendarDays, Search } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { dispatchDay, type DispatchFilters } from '@/lib/dispatchOrderFilters';
import FormDialog, { FormDialogHeader } from './FormDialog';
import modal from './FormDialog.module.css';
import Button from './ui/Button';

type Props = {
  value: DispatchFilters;
  onChange: (next: DispatchFilters) => void;
  staff?: boolean;
  completed?: boolean;
};

const periods = [['今天', 0, 0], ['昨天', -1, -1], ['近 7 日', -6, 0], ['近 30 日', -29, 0]] as const;
const fields = { order: '下单日', delivery: '交付日' } as const;

function DateDialog({value, onChange, close}: Props & {close: () => void}) {
  const [range, setRange] = useState(value);
  const [now] = useState(Date.now);
  const invalid = range.to && range.from > range.to;
  return <FormDialog titleId="dispatch-dates" close={close}
    className={`${modal.panel} ${modal.publish} flex w-[min(94vw,24rem)] flex-col text-sm`}>
    <FormDialogHeader title="筛选日期" titleId="dispatch-dates" close={close} closeLabel="关闭日期筛选"/>
    <div className={`${modal.body} space-y-4 px-[var(--dialog-inset)] py-4`}>
      <div className="grid grid-cols-2 border-b border-white/10" role="group" aria-label="日期类型">
        {(['order','delivery'] as const).map(by => <Button type="button" key={by} aria-pressed={range.by === by}
          onClick={() => setRange({...range, by})}
          className="min-h-10 border-b-2 border-transparent text-white/65 aria-pressed:border-[var(--zm-action)] aria-pressed:text-[var(--zm-action)]">{fields[by]}</Button>)}
      </div>
      <div className="grid grid-cols-4 gap-1.5 max-[360px]:grid-cols-2">
        {periods.map(([text, start, end]) => {
          const from = dispatchDay(now, start), to = dispatchDay(now, end);
          return <Button key={text} type="button" variant="secondary" className="min-h-9 px-0.5 text-xs"
            aria-pressed={range.from === from && range.to === to} onClick={() => setRange({...range, from, to})}>{text}</Button>;
        })}
      </div>
      <div className="grid grid-cols-2 gap-3 max-[390px]:grid-cols-1">
        {(['from','to'] as const).map(key => <label key={key} className="min-w-0 space-y-1 text-xs text-white/65">
          {key === 'from' ? '开始日期' : '结束日期'}
          <input type="date" min="1970-01-01" max="9998-12-31" className="zaomeng-input block min-h-10 w-full min-w-0 rounded-lg px-2 text-sm" value={range[key]}
            onChange={event => setRange({...range, [key]: event.currentTarget.value})}/>
        </label>)}
      </div>
      {invalid && <p role="alert" className="text-xs text-rose-200">结束日期不能早于开始日期</p>}
    </div>
    <footer className={`${modal.footer} justify-end`}>
      <Button type="button" variant="secondary" className="mr-auto min-h-10" onClick={() => onChange({...range, by:'order', from:'', to:''})}>清除</Button>
      <Button type="button" variant="primary" className="min-h-10 px-5" disabled={!range.from || !range.to || !!invalid || range.from < '1970-01-01' || range.to > '9998-12-31'} onClick={() => onChange(range)}>应用</Button>
    </footer>
  </FormDialog>;
}

export default function DispatchOrderFilters({value, onChange, staff, completed}: Props) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState(value.q);
  const [previous, setPrevious] = useState(value.q);
  const timer = useRef<number | undefined>(undefined);
  const composing = useRef(false);
  if (previous !== value.q) { setPrevious(value.q); setQuery(value.q); }
  useEffect(() => () => window.clearTimeout(timer.current), [value.q, value.by, value.from, value.to, staff]);
  function submit(text: string, delay = 0) {
    window.clearTimeout(timer.current);
    if (composing.current || value.q === text.trim()) return;
    const run = () => onChange({...value, q:text.trim()});
    if (delay && text) timer.current = window.setTimeout(run, delay);
    else run();
  }
  const span = value.from && `${value.from.slice(5)}${value.to === value.from ? '' : ' 至 ' + value.to.slice(5)}`;
  const hint = value.from ? `${fields[value.by]} ${value.from}${value.to === value.from ? '' : ' 至 ' + value.to}` : '筛选日期';
  return <div className="flex min-w-0 items-center gap-2">
    <label className="relative min-w-0 flex-1">
      <Search size={16} aria-hidden className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-white/50" />
      <input aria-label="搜索订单" type="search" maxLength={100} placeholder="搜索订单"
        title={staff ? '订单号、名称、买家或画师' : '订单号或名称'}
        className="zaomeng-input h-10 w-full min-w-0 rounded-lg pr-2 pl-9 text-base sm:text-sm" value={query}
        onChange={event => {setQuery(event.currentTarget.value); submit(event.currentTarget.value, 300);}}
        onCompositionStart={() => {composing.current = true; window.clearTimeout(timer.current);}}
        onCompositionEnd={event => {composing.current = false; submit(event.currentTarget.value, 300);}}
        onKeyDown={event => {if (event.key === 'Enter' && !event.nativeEvent.isComposing) submit(query);}} />
    </label>
    <Button type="button" variant="secondary" className="h-10 shrink-0" aria-label="筛选日期" aria-haspopup="dialog"
      title={hint} aria-pressed={!!value.from} onClick={() => setOpen(true)}><CalendarDays size={16} aria-hidden />
      {value.from ? <span className="flex flex-col text-xs"><span>{fields[value.by]}</span><small className="text-[11px]">{span}</small></span> : '日期'}
    </Button>
    {open && <DateDialog value={value.from ? value : {...value, by: completed ? 'delivery' : 'order'}} close={() => setOpen(false)}
      onChange={next => {window.clearTimeout(timer.current); setOpen(false); onChange({...next, q:query.trim()});}}/>}
  </div>;
}
