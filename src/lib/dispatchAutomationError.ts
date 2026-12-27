import { cancellationPending } from './dispatchCancellation';

export class DispatchAutomationError extends Error {
  constructor(readonly status: number, message: string, readonly code?: 'BUYER_MESSAGE_CHANGED') { super(message); }
}

export function requireNoIntervention(order:{interventionMessageId:string|null; cancellationHistory?:unknown}) {
  if (cancellationPending(order.cancellationHistory)) throw new DispatchAutomationError(409,'订单已暂停，请先处理取消申请');
  if (order.interventionMessageId) throw new DispatchAutomationError(409,'订单已暂停，请先在订单沟通中处理买家的人工介入请求');
}
