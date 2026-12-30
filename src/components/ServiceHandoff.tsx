import type {Handoff} from '@/lib/dispatchReception';

export default function ServiceHandoff({info}:{info:Handoff}) {
  return <dl className="my-1 max-h-32 shrink-0 overflow-auto text-xs leading-5 text-white/85 [overflow-wrap:anywhere]">
    {([['客户诉求',info.request],['订单状态',info.status],['已处理',info.done],['需要你决定',info.decision]]).map(([key,value])=>
      <div key={key}><dt className="inline font-medium text-white">{key}：</dt><dd className="inline">{value}</dd></div>)}
  </dl>;
}
