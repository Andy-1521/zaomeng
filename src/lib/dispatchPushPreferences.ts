export const buyerTopics = {
  delivery: '作品交付', revision: '修改稿交付', reply: '客服回复',
};
export const adminTopics = {
  assignment: '普通新订单', urgent: '加急和特急订单', deadline: '临期和超时',
  review: '作品待审核', question: '画师提问', failure: '制作异常',
  message: '买家消息', sale: '售后和取消申请', handoff: '客服转人工',
};
export type PushTopic = keyof typeof buyerTopics | keyof typeof adminTopics;
export type QuietHours = { enabled: boolean; start: string; end: string; zone: string; allowCritical: boolean };
export type PushPreferences = {
  topics?: Partial<Record<PushTopic, boolean>>;
  since?: Partial<Record<PushTopic, number>>;
  quiet?: QuietHours;
};

export function topicEnabled(settings: PushPreferences, topic: PushTopic) {
  return settings.topics?.[topic] ?? topic !== 'assignment';
}

export function allowsPush(settings: PushPreferences, event: { topic: PushTopic; at: number; critical?: boolean }, now: number) {
  if (!topicEnabled(settings, event.topic) || event.at < (settings.since?.[event.topic] ?? 0)) return false;
  const quiet = settings.quiet;
  if (!quiet?.enabled || (quiet.allowCritical && event.critical)) return true;
  const clock = new Intl.DateTimeFormat('en-GB', { timeZone: quiet.zone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' });
  const silent = (time: string) => quiet.start < quiet.end
    ? time >= quiet.start && time < quiet.end : time >= quiet.start || time < quiet.end;
  // A delayed poll or retry must not replay last night's muted messages.
  return !silent(clock.format(now)) && !silent(clock.format(event.at));
}
