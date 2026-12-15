import assert from "node:assert/strict";
import test from "node:test";
import { artworkReviewNotification, deadlineLabel, deadlineStage, groupNotifications, isActiveNotification, type InboxItem } from "./notificationFeed";

const row = (id: string, extra: Partial<InboxItem> = {}): InboxItem => ({
  id, key: id, kind: "dispatch", title: id, description: id, tone: "info",
  href: "/dispatch?view=mine&order=A", createdAt: "2026-10-01", read: false,
  orderId: "A", ...extra,
});

test("active inbox hides acknowledged updates and finished tasks while keeping pending actions", () => {
  const events = [
    row('new'), row('seen', {read:true}), row('done', {handled:true}),
    row('stale', {handled:true, actionable:true}), row('pending', {read:true, actionable:true}),
    row('chat', {read:true, chat:{orderId:'A',messageId:'m'}}),
  ];
  const active = events.filter(isActiveNotification);
  assert.deepEqual(active.map(item => item.id), ['new', 'pending']);
  const [group] = groupNotifications(active);
  assert.equal(group.primary.id, 'pending');
  assert.equal(group.unreadCount, 1);
  assert.equal(group.items.length, 2);
});

test("one order keeps every receipt and link, with an active action ahead of a newer message", () => {
  const confirm = row("delivery", { actionLabel: "确认交付", actionable: true, read: true });
  const chat = row("chat", { chat: { orderId: "A", messageId: "m" }, href: confirm.href + "&chat=1", createdAt: "2026-11-01" });
  const wallet = row("wallet", { orderId: undefined, kind: "wallet", href: "/profile/transactions", createdAt: "2026-12-01" });
  const waiting = row("chat-B", { orderId: "B", chat: { orderId: "B", messageId: "b" } });
  const groups = groupNotifications([wallet, chat, waiting, confirm]);
  assert.deepEqual(groups.map(group => group.section), ["action", "chat", "updates"]);
  assert.deepEqual(groups[0].items, [chat, confirm]);
  assert.equal(groups[0].primary, confirm);
  assert.equal(groups[0].unreadCount, 1);
  assert.equal(groupNotifications([{ ...chat, read: true }])[0].section, "updates");
});

test("reading a task never clears the order action; independent non-order events stay separate", () => {
  const task = row("task", { read: true, actionable: true, actionLabel: "交付作品" });
  const first = row("sale-1", { kind: "wallet", orderId: undefined, href: "/profile/transactions" });
  const second = { ...first, id: "sale-2", key: "sale-2" };
  const groups = groupNotifications([task, first, second]);
  assert.equal(groups.length, 3);
  assert.equal(groups[0].section, "action");
  assert.equal(groups[0].unreadCount, 0);
});

test("artwork tasks link admins to the specific draft and issue a fresh receipt per version", async () => {
  const { artworkReviewNotification } = await import("./notificationFeed");
  const job = { jobId: "job/1", orderId: "A", orderNumber: "K2196", title: "小玉", status: "review", version: 2, updatedAt: "2026-12-01T06:00:00Z" };
  const first = artworkReviewNotification(job)!;
  assert.equal(first.href, "/dispatch?view=hall&panel=reviews&job=job%2F1");
  assert.equal(first.actionable, true);
  assert.notEqual(artworkReviewNotification({ ...job, version: 3 })!.id, first.id);
  assert.equal(artworkReviewNotification({ ...job, status: "failed" })!.tone, "danger");
  assert.equal(artworkReviewNotification({ ...job, status: "approved" }), null);
});

test("a returned draft is a record and the completed revision creates a fresh review task", () => {
  const job = {jobId:"j",orderId:"A",orderNumber:"DP1",title:"图案",version:16,status:"review",updatedAt:"2026-12-02T07:30:00Z",isRevision:true,round:1,fileVersion:2};
  const item = artworkReviewNotification(job)!;
  assert.equal(item.alertType,"revision-ready");
  assert.match(item.description,/第\s*1\s*次修改/);
  assert.doesNotMatch(item.description,/V16/);
  const handled = row("prior",{handled:true,read:true,title:"已退回 V11"});
  const [g]=groupNotifications([handled,{...item,key:item.id,read:false}]);
  assert.equal(g.primary.id,item.id);
  assert.equal(g.unreadCount,1);
  assert.equal(groupNotifications([handled])[0].section,"updates");
});

test("outstanding deadlines cross the warning threshold even after reading; handled work stops reminding",()=>{
  const now=Date.parse("2026-12-02T08:00:00Z");
  const overdue=row("late",{orderId:"X",actionable:true,deadline:new Date(now-60000).toISOString(),read:true});
  const soon=row("soon",{orderId:"Y",actionable:true,deadline:new Date(now+7200000).toISOString()});
  const future=row("later",{orderId:"Z",actionable:true,deadline:new Date(now+7200001).toISOString()});
  assert.equal(deadlineStage(overdue,now),"overdue");
  assert.equal(deadlineStage(soon,now),"soon");
  assert.equal(deadlineStage(future,now),null);
  assert.equal(deadlineStage({...overdue,actionable:false},now),null);
  assert.match(deadlineLabel(soon,now),/2 小时/);
  assert.deepEqual(groupNotifications([future,soon,overdue],now).map(g=>g.primary.id),["late","soon","later"]);
});

test('review tasks show a safe next step without guessing the cause or exposing diagnostics',()=>{
  const job = {jobId:'j',orderNumber:'DP1',title:'返稿',status:'failed',version:1,updatedAt:'2026-12-14T01:00:00Z'};
  for(const [failureReason,expected] of [
    ['当前临摹模型不支持该输出模式','生图模式不支持'],['生图服务返回 HTTP 502','生图服务暂不可用'],
    ['NOT_ENOUGH_BALANCE','生图额度待核对'],['返修对照未通过','返修改动待核实'],['Photoshop 制版失败','PSD 制作中断'],
    ['参考图上传失败','参考图上传失败'],['审稿文件上传失败','返稿上传中断'],['画师超时','制作超时'],
    ['Codex 核稿请求过大（413），请从已保存的分层和回图续作','核稿资料过大'],
    ['模板尺寸不匹配','模板待核对'],['未知错误','中断原因待查'],['生图失败','生图未完成']]){
    const item=artworkReviewNotification({...job,failureReason:failureReason+' private-detail'})!;
    assert.equal(item.actionLabel,expected);
    assert.doesNotMatch(JSON.stringify(item),/private-detail/);
  }
  assert.equal(artworkReviewNotification({...job,status:'review',flatStage:'approved'})!.actionLabel,'审核 PSD');
});

test("a question from the artist asks for a reply without reporting a technical failure", () => {
  const item = artworkReviewNotification({ jobId:"q", orderNumber:"DP1", title:"画稿", status:"failed",
    version:3, updatedAt:"2026-12-03T01:00:00Z", awaitingReply:true })!;
  assert.equal(item.alertType, "artist-question");
  assert.equal(item.tone, "warning");
  assert.match(item.actionLabel || "", /回复/);
});
