import assert from "node:assert/strict";
import test from "node:test";
import { artworkReviewNotification, deadlineLabel, deadlineStage, groupNotifications, isActiveNotification, retireEarlierProgress, type InboxItem } from "./notificationFeed";

const row = (id: string, extra: Partial<InboxItem> = {}): InboxItem => ({
  id, key: id, kind: "dispatch", title: id, description: id, tone: "info",
  href: "/dispatch?view=mine&order=A", createdAt: "2026-10-01", read: false,
  orderId: "A", ...extra,
});

test('review replaces an older acceptance on the same order without acknowledging other events', () => {
  const progress = row('dispatch-A', {status:'制作中'});
  const review = row('review', {actionable:true, kind:'admin-artwork', createdAt:'2026-10-02'});
  const other = row('dispatch-B', {status:'制作中', orderId:'B'});
  const chat = row('reply', {chat:{orderId:'A',messageId:'m'}});
  const active = retireEarlierProgress([progress,review,other,chat]).filter(isActiveNotification);
  assert.deepEqual(active, [review,other,chat]);
  assert.equal(progress.handled,undefined);
  for (const change of [{handled:true},{createdAt:'2026-09-30'},{orderId:'B'},{actionable:false}]) {
    assert.ok(isActiveNotification(retireEarlierProgress([progress,{...review,...change}])[0]));
  }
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
  assert.equal(deadlineLabel(overdue,now+59000),'已超时 1 分钟');
  assert.equal(deadlineLabel(overdue,now-59000),'刚到期');
  assert.equal(deadlineLabel(overdue,now+86400000-60000),'已超时 1 天');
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
  const disk = artworkReviewNotification({...job,awaitingReply:true,failureReason:'Photoshop 暂存盘已满'})!;
  assert.equal(disk.alertType,'review-failed');
  assert.equal(disk.actionLabel,'Photoshop 暂存盘已满');
});

test('local production failures take precedence over the last model stage and keep station details private', () => {
  const job = {jobId:'local',orderNumber:'DP1',title:'实底',status:'failed',version:1,updatedAt:'2026-12-22T07:54:00Z',failureStage:'model'};
  for (const [failureReason, expected] of [
    ['请解锁登录钥匙串并检查凭据 private-detail', '制作端凭据不可用'],
    ['请在 Windows 凭据管理器中核对通用凭据 private-detail', '制作端凭据不可用'],
    ['Windows 凭据管理器中的凭据编码无效：private-detail', '制作端凭据不可用'],
    ['制作步骤异常（FileNotFoundError），请检查本机工作目录或重新排队', '制作文件未找到'],
    ['制作文件名无效', '制作文件名无效'],
    ['提问稿或核稿记录校验失败，请核对原稿，禁止重复生图 private-detail', '旧稿续作校验未通过'],
    ['Codex 未提交 action.json；请检查制作日志中的最终回复', '画师未提交制作步骤'],
    ['生图服务返回 HTTP 401', '制作端授权待查'],
    ['未知问题', '生图未完成'],
  ]) {
    const item = artworkReviewNotification({...job, failureReason})!;
    assert.equal(item.actionLabel, expected);
    assert.doesNotMatch(JSON.stringify(item), /private-detail|FileNotFoundError|action\.json/);
  }
});

test('artist startup and process failures do not imply an authorization problem', () => {
  const job = {jobId:'artist',orderNumber:'DP1',title:'实底',status:'failed',version:1,updatedAt:'2026-12-22T07:54:00Z',failureStage:'model'};
  for (const [reason, label, advice] of [
    ['Codex 项目任务未完成，请检查本机 Codex 登录及制作日志', '画师任务未完成', /制作日志/],
    ['画师启动配置无效', '画师启动配置无效', /启动参数/],
    ['画师启动配置无效：Windows 沙箱与文件权限不兼容', '画师工作目录不可用', /隔离配置/],
    ['画师启动配置无效：Windows 受限命令自检失败', '画师工作目录不可用', /本单目录/],
    ['制作端无法启动 Codex，请核对可执行文件路径', '画师程序无法启动', /程序路径/],
    ['画师制作进程未完成', '画师制作进程未完成', /已有稿件/],
    ['画师制作进程未完成，Windows 报告内存分配失败', '制作电脑内存分配失败', /虚拟内存/],
    ['画师制作进程未完成，Windows 报告系统提交额度不足', '制作电脑内存分配失败', /虚拟内存/],
    ['画师制作进程未完成，Windows 报告系统资源不足', '制作电脑资源不足', /系统资源/],
    ['画师制作进程未完成，Windows 报告本机会话数据库异常或占用', '制作会话暂不可用', /会话数据库/],
    ['画师制作进程未完成，Windows 报告进程内存访问异常', '画师程序异常退出', /程序崩溃/],
    ['画师制作进程未完成，Windows 报告控制中断', '制作进程被中断', /退出记录/],
    ['画师制作进程未完成，制作服务报告用量限制', '制作服务用量受限', /可用额度/],
    ['画师制作进程未完成，工具调用记录不完整', '制作会话记录不完整', /已保存/],
    ['画师制作进程未完成，制作服务未接受本轮请求', '制作请求未被接受', /请求参数/],
    ['Codex 服务 HTTP 403', '制作端授权待查', /服务权限/],
  ] as const) {
    const item = artworkReviewNotification({...job, failureReason:`${reason} private-detail`})!;
    assert.equal(item.actionLabel, label);
    assert.match(item.description, advice);
    assert.doesNotMatch(JSON.stringify(item), /private-detail|Codex/);
  }
});

test('known worker failures override a stale question without hiding real artwork questions', () => {
  const job = {jobId:'process',orderNumber:'DP1',title:'稿件',status:'failed',version:1,updatedAt:'2026-12-23T06:00:00Z',awaitingReply:true};
  for (const [failureReason,label] of [
    ['画师制作进程未完成，Windows 报告系统提交额度不足','制作电脑内存分配失败'],
    ['画师启动配置无效：Windows 受限命令自检失败','画师工作目录不可用'],
    ['制作端无法启动 Codex，请核对可执行文件路径','画师程序无法启动'],
    ['制作端连续三次失联，请检查连接后重试','制作端连接中断'],
  ]) {
    const item = artworkReviewNotification({...job,failureReason})!;
    assert.equal(item.alertType,'review-failed');
    assert.equal(item.actionLabel,label);
    assert.doesNotMatch(JSON.stringify(item),/Windows 报告|回复画师|Codex/);
  }
  for (const failureReason of ['画师制作进程未完成这几个字要留吗？','请确认是否印上“画师启动配置无效”','PSD 的白墨是否避开字尾？']) {
    assert.equal(artworkReviewNotification({...job,failureReason})!.alertType,'artist-question');
  }
});

test('Windows disk failures override a stale question without revealing the drive or assuming a full disk', () => {
  const job = {jobId:'disk',orderNumber:'DP1',title:'稿件',status:'failed',version:1,updatedAt:'2026-12-23T06:00:00Z',awaitingReply:true,failureStage:'photoshop'};
  for (const drive of ['系统盘','应用数据盘','用户目录盘','临时盘']) {
    const full = artworkReviewNotification({...job,failureReason:`Windows ${drive} C: 仅余 0.8 GiB，低于 2 GiB 保护线。等待超时，释放空间后按原要求重试制版`})!;
    assert.equal(full.alertType, 'review-failed');
    assert.equal(full.actionLabel, `${drive}空间不足`);
    assert.match(full.description, /释放.*2 GiB/);
    assert.doesNotMatch(JSON.stringify(full), /C:|0\.8 GiB|回复画师/);
    const unknown = artworkReviewNotification({...job,failureReason:`无法检查 Windows ${drive}，请核对可用空间。制作端停止，释放空间后按原要求重试制版`})!;
    assert.equal(unknown.alertType, 'review-failed');
    assert.equal(unknown.actionLabel, `${drive}空间无法核实`);
    assert.match(unknown.description, /访问/);
    assert.doesNotMatch(unknown.description, /空间不足|释放/);
  }
  const plate = artworkReviewNotification({...job,failureReason:'制作盘仅余 8.5 GiB，低于 10 GiB 保护线，请释放空间并检查 Photoshop 暂存盘'})!;
  assert.equal(plate.actionLabel, '制作盘空间不足');
  const startup = artworkReviewNotification({...job,failureReason:'画师启动配置无效：Codex 线程启动自检失败，本机磁盘空间不足'})!;
  assert.equal(startup.actionLabel, '制作电脑磁盘空间不足');
  const question = artworkReviewNotification({...job,failureReason:'Windows 临时盘这行字需要保留吗？'})!;
  assert.equal(question.alertType, 'artist-question');
});

test('a lost worker or site connection is not evidence of a generation or upload failure', () => {
  const job = {jobId:'lost',orderNumber:'DP1',title:'稿件',status:'failed',version:1,updatedAt:'2026-12-23T06:00:00Z'};
  for (const failureStage of ['model','upload']) {
    for (const failureReason of ['制作端失联','制作端连续三次失联，请检查连接后重试','画师与网站通信网络连接中断，请核对网络并重试','画师与网站通信返回 HTTP 503']) {
      const item = artworkReviewNotification({...job,failureStage,failureReason})!;
      assert.equal(item.actionLabel, '制作端连接中断');
      assert.match(item.description, /原任务/);
    }
  }
  assert.equal(artworkReviewNotification({...job,failureStage:'model',failureReason:'生图服务返回 HTTP 503'})!.actionLabel, '生图服务暂不可用');
  assert.equal(artworkReviewNotification({...job,failureStage:'upload',failureReason:'审稿文件上传网络连接中断'})!.actionLabel, '返稿上传中断');
});

test("a question from the artist asks for a reply without reporting a technical failure", () => {
  const item = artworkReviewNotification({ jobId:"q", orderNumber:"DP1", title:"画稿", status:"failed",
    version:3, updatedAt:"2026-12-03T01:00:00Z", awaitingReply:true })!;
  assert.equal(item.alertType, "artist-question");
  assert.equal(item.tone, "warning");
  assert.match(item.actionLabel || "", /回复/);
});
