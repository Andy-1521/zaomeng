import { dispatchOrderFields, mayReviewOrder, reviewOwnership } from "@/lib/dispatchReviewer";
import { dispatchFailure, isWorkerInterruption } from '@/lib/dispatchFailure';
import { buyerProgress } from '@/lib/dispatchCardState';
import { assignmentStates } from "@/storage/database/dispatchAssignment";
import { deliveryPreviewFields, deliveryImageUrl } from "@/lib/dispatchDeliveryPreview";
import { assertAliyunOSSObjectExists, getAliyunOSSThumbnailUrlFromUrl } from "@/lib/aliyunOSS";
import { getDispatchCounts, getDispatchGroup, parseDispatchGroup } from "@/lib/dispatchOrderGroup";
import { NextRequest, NextResponse } from "next/server";
import { getOrdersWithAfterSale } from "@/lib/dispatchAfterSale";
import { getDispatchActor } from "@/lib/dispatchActor";
import { canAccessDispatchView, canDeliverDispatchOrders, getDispatchHallFilter, isDispatchHallOrder, isDispatchTask } from "@/lib/dispatchPermissions";
import { canDeliverDispatchOrder } from "@/lib/dispatchTransitions";
import { matchesDispatchFilters, readDispatchFilters } from '@/lib/dispatchOrderFilters';
import { previewDeskTickets } from '@/lib/localPreviewRevisionMessages';
import { isAllowedDispatchAssetUrl } from "@/lib/dispatchAccess";
import { activeRevisionJobs, dispatchOrderManager, normalizeDispatchOrderInput } from "@/storage/database/dispatchOrderManager";
import { ticketProgressFor } from '@/lib/dispatchTicketProgress';
import { latestResolvedTicket } from '@/lib/dispatchTicketMessages';
import { createPreviewDispatchOrder, previewPublishedVersions, previewDeliverySummaries, isLocalDispatchPreviewRequest, listPreviewDispatchOrders, previewAfterSaleAssignmentIds, previewDispatchAssignmentMode } from "@/lib/localPreviewDispatchOrders";

import { accountBadges } from "@/lib/dispatchAccountBadges";
import { getDb, getMysqlPool } from "@/storage/database/client";
import type { RowDataPacket } from "mysql2/promise";

async function hallReviewLinks(orders: { id: string }[], adminHall: boolean) {
  const links = new Map<string, { id: string; status: string; waitingForBuyer:boolean; progressAt?: string; failureLabel?:string; flatStage?: 'preview' | 'approved'; isRevision: boolean; awaitingReply:boolean; round: number | null; stage: string | null; connectionWarning: string | null }>();
  if (adminHall && orders.length) {
    const pool = await getMysqlPool();
    const [jobs] = await pool.query<RowDataPacket[]>(
      `SELECT order_id, id, status, revision_round, production_mode, worker_stage, j.error,
        DATE_FORMAT(IF(status='processing', worker_progress_at, updated_at), '%Y-%m-%dT%H:%i:%sZ') AS progress_at,
        JSON_UNQUOTE(JSON_EXTRACT(j.checks_json, '$.flatStage')) AS flat_stage,
        (status='failed' AND issue_json IS NOT NULL) AS awaiting_reply,
        (reply_until>UTC_TIMESTAMP(3)) AS waiting_for_buyer,
        CASE WHEN status='processing' AND production_mode='automation' THEN
          CASE WHEN updated_at <= UTC_TIMESTAMP(3) - INTERVAL 90 SECOND THEN '画师联系中断'
               WHEN worker_stage='reconnecting' THEN '制作端正在重新连接' END END AS connection_warning,
        (COALESCE(revision_round, 0) > 0 OR COALESCE(revision_note, '') <> '' OR COALESCE(JSON_LENGTH(revision_attachments),0) > 0 OR EXISTS
         (SELECT 1 FROM dispatch_automation_review_messages m WHERE m.job_id = j.id AND m.message_kind NOT IN ('reassign','plate'))) AS is_revision
       FROM dispatch_automation_jobs j WHERE order_id IN (?) AND status IN ('review','failed','queued','processing','approved')`,
      [orders.map(order => order.id)],
    );
    for (const job of jobs) {
      const isRevision = Number(job.is_revision) === 1;
      const awaitingReply = Boolean(job.awaiting_reply) && !isWorkerInterruption(job.error);
      if (job.production_mode === "automation" || isRevision || job.status === "review" || job.status === "failed" || job.status === "approved")
        links.set(job.order_id, { id: job.id, status: job.status, isRevision, awaitingReply,
          progressAt: job.progress_at ?? undefined, waitingForBuyer:Boolean(job.waiting_for_buyer),
          failureLabel: job.status === 'failed' && !awaitingReply ? dispatchFailure(job.error,job.worker_stage).label : undefined,
          flatStage: job.flat_stage === 'preview' || job.flat_stage === 'approved' ? job.flat_stage : undefined,
          stage: job.status === "processing" && job.production_mode === "automation" ? job.worker_stage : null, round: job.revision_round ?? null, connectionWarning: job.connection_warning ?? null });
    }
  }
  return links;
}

async function activeRevisions(orders: {id:string;status:string;interventionMessageId?:string|null}[]) {
  const delivered = orders.filter(order => ["delivered","completed","in_progress"].includes(order.status));
  const jobs = await activeRevisionJobs(await getDb(), delivered.map(order => order.id));
  const held = new Set(delivered.filter(order=>order.interventionMessageId).map(order=>order.id));
  return new Map(jobs.map(job => {
    const ticketProgress = ticketProgressFor(job);
    if (ticketProgress && held.has(job.orderId)) ticketProgress.stage='paused';
    return [job.orderId, { manual: job.mode === 'manual', status: job.status, ticketProgress }];
  }));
}

function isDatabaseUnavailable(error: unknown) {
  const message = [error instanceof Error ? error.message : "", error instanceof Error && error.cause instanceof Error ? error.cause.message : ""].join(" ");
  return /ECONNREFUSED|ETIMEDOUT|connect |缺少 MYSQL_URL/i.test(message);
}

function safeMessage(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  return /^(实付金额|钻石余额|请|手机壳材质|交付时效|图片地址|图片或附件|附件信息|未选择)/.test(message) ? message : "派单暂时无法处理，请稍后重试";
}

export async function GET(request: NextRequest) {
  let actor;
  try {
    actor = await getDispatchActor(request);
  } catch (error) {
    console.error("[Dispatch] 读取当前用户权限失败", error);
    return NextResponse.json({ success: false, message: "派单暂时无法加载" }, { status: 500 });
  }
  if (!actor) return NextResponse.json({ success: false, message: "请先登录" }, { status: 401 });
  const view = request.nextUrl.searchParams.get("view");
  const dispatchView = view === "hall" || view === "accepted" ? view : "mine";
  if (!canAccessDispatchView(actor, dispatchView)) {
    return NextResponse.json({ success: false, message: "当前账号无权访问此派单视图" }, { status: 403 });
  }
  const group = parseDispatchGroup(request.nextUrl.searchParams.get("group"));
  const page = Number(request.nextUrl.searchParams.get("page") || "1");
  if (!Number.isSafeInteger(page) || page < 1 || page > 1000000) {
    return NextResponse.json({ success: false, message: "页码无效" }, { status: 400 });
  }
  const staff = actor.isAdmin || Boolean(actor.isReviewer);
  const adminHall = dispatchView === "hall" && staff;
  const mayViewConversation = dispatchView === "mine" || staff;
  const params = request.nextUrl.searchParams;
  const hallStatus = getDispatchHallFilter(adminHall, params.get("status"));
  const filters = readDispatchFilters(params);
  if (((params.get('from') || params.get('to')) && !filters.from) || (params.has('by') && !['order','delivery'].includes(params.get('by')!))) {
    return NextResponse.json({success:false, message:'筛选日期无效'}, {status:400});
  }
  const pageSize = Number(request.nextUrl.searchParams.get("pageSize") ?? 100);
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    return NextResponse.json({ message: "每页订单数无效" }, { status: 400 });
  }
  const paging = { limit: pageSize + 1, offset: (page - 1) * pageSize };
  const access = dispatchView === "mine" ? { userId: actor.id }
    : dispatchView === "accepted" ? { designerUserId: actor.id, designerName: actor.username }
    : adminHall ? {} : { status: "pending_assignment" as const };
  const scope = {...access, filters, desk: adminHall ? actor : undefined};
  const filter = dispatchView !== "hall" ? { group }
    : isDispatchTask(hallStatus) ? {task:hallStatus}
    : hallStatus === "delivered" ? { group: "review" as const }
    : (hallStatus === "aftersale" || hallStatus === "completed") ? { group: hallStatus }
    : { status: hallStatus };
  try {
    const [orders, countRows] = await Promise.all([
      dispatchOrderManager.list({ ...scope, ...filter, ...paging }),
      dispatchOrderManager.statusCounts(scope),
    ]);
    const hasMore = orders.length > pageSize;
    if (hasMore) orders.pop();
    const target = request.nextUrl.searchParams.get("order");
    let detailOnlyId: string | undefined;
    if (target && !orders.some(order => order.id === target)) {
      const extra = await dispatchOrderManager.getById(target);
      if (extra && (dispatchView === "hall" ? isDispatchHallOrder(extra, adminHall) : dispatchView === "mine" ? extra.userId === actor.id :
        (extra.designerUserId === actor.id || (!extra.designerUserId && extra.designerName === actor.username)))) {
        detailOnlyId = extra.id;
        orders.push(extra);
      }
    }
    const [afterSale, names, histories, reviewLinks, revisions, assignments] = await Promise.all([getOrdersWithAfterSale(orders), accountBadges(orders, staff), dispatchOrderManager.deliverySummaries(orders,actor), hallReviewLinks(orders, adminHall), activeRevisions(orders), staff ? assignmentStates(orders.map(order => order.id)) : undefined]);
    return NextResponse.json({ success: true, data: await Promise.all(orders.map(async order => ({
      ...(target === order.id && { sourcePreviewUrls: await Promise.all([...new Set([order.sourceImageUrl,...(order.sourceImageUrls ?? [])])].map(url =>
        getAliyunOSSThumbnailUrlFromUrl(url, 960, 1800 - Math.floor(Date.now() / 1000) % 900))) }),
      sourceThumbnailUrl: await getAliyunOSSThumbnailUrlFromUrl(order.sourceImageUrl, 256, 1800 - Math.floor(Date.now() / 1000) % 900),
      ...dispatchOrderFields(order), ...assignments?.get(order.id),
      ...(!order.deliveredAt && ['pending_assignment','in_progress'].includes(order.status) &&
        ((dispatchView === 'mine' && order.userId === actor.id) || dispatchView === 'accepted' ||
          (dispatchView === 'hall' && canDeliverDispatchOrders(actor) && canDeliverDispatchOrder(order, actor))) &&
        {requirementsRevision: order.requirementsRevision}),
      ...(dispatchView === "mine" && order.userId === actor.id && {productionProgress: buyerProgress(order.status, revisions.get(order.id))}),
      ...(mayViewConversation && ['delivered','completed'].includes(order.status) && {ticketProgress: revisions.get(order.id)?.ticketProgress ?? null}),
      ...((order.userId === actor.id || staff) && {cancellationHistory:order.cancellationHistory?.map(({action,reason,at})=>({action,reason,at}))}),
      ...(staff && {reviewOwnership:reviewOwnership(order,actor,names.get(order.reviewerId || "")),
        canAssign:!!assignments?.get(order.id)?.canAssign && mayReviewOrder(order,actor),
        canClaimAndAssign:adminHall && !actor.isAdmin && !!actor.isReviewer && !order.reviewerId && !!assignments?.get(order.id)?.canAssign}),
      ...(adminHall && hallStatus === 'resolved' && order.id !== detailOnlyId && {resolvedTicketCount:order.resolvedTicketCount, resolvedTicketNo:order.resolvedTicketNo}),
      artworkReview: reviewLinks.get(order.id), revisionInProgress: ["delivered","completed"].includes(order.status) && revisions.has(order.id), managedProduction: revisions.has(order.id),
      manualRevision: dispatchView === "accepted" && revisions.get(order.id)?.manual ? revisions.get(order.id)?.status : undefined, ...deliveryPreviewFields(order, histories.get(order.id)),
      ...(!mayViewConversation && {hasOrderConversation:undefined}), designerAccount: order.designerUserId ? names.get(order.designerUserId) : undefined, buyerAccount: staff ? names.get(order.userId) : undefined, buyerName: staff ? names.get(order.userId)?.name : undefined, hasAfterSale: afterSale.has(order.id),
    }))), counts: getDispatchCounts(countRows), detailOnlyId, hasMore, serverTime: new Date().toISOString() });
  } catch (error) {
    if (isDatabaseUnavailable(error) && isLocalDispatchPreviewRequest(request.nextUrl)) {
      const orders = dispatchView === "hall"
        ? (await listPreviewDispatchOrders() || []).filter(order => isDispatchHallOrder(order, adminHall))
        : dispatchView === "accepted"
          ? await listPreviewDispatchOrders(undefined, undefined, { userId: actor.id, username: actor.username }) || []
          : await listPreviewDispatchOrders(actor.id) || [];
      const accountRows = orders.flatMap(order => [order, ...(order.afterSalePreference ? [{userId:order.userId,designerUserId:order.afterSalePreference.artistId}] : [])]);
      const [afterSale, names, histories, tickets, afterSalePlans] = await Promise.all([getOrdersWithAfterSale(orders, true), accountBadges(accountRows, staff, true),
        previewDeliverySummaries(orders), adminHall ? previewDeskTickets(orders, actor) : null, previewAfterSaleAssignmentIds(orders)]);
      const categories = orders.filter(order => matchesDispatchFilters(order, filters, adminHall
        ? [names.get(order.userId)?.name, order.designerName, names.get(order.designerUserId || '')?.name] : [])).map(order => {
        const history = histories.get(order.id);
        const personalGroup = getDispatchGroup(order.status, history?.hasOpenTickets ?? afterSale.has(order.id), history?.revisionAwaitingReview);
        const category = personalGroup === "aftersale" ? personalGroup : order.status;
        const resolved = tickets && latestResolvedTicket(tickets.resolutions.get(order.id) ?? [],
          history?.deliveryVersions.map(v => ({version:v.version, at:v.deliveredAt})) ?? []);
        return { order, personalGroup, category, total: 1, reply: Number(!!tickets?.reply.has(order.id)),
          resolved: Number(!!resolved), resolvedTicketNo: resolved?.ticketNo, resolvedTicketCount: resolved?.count, resolvedAt:resolved?.at ?? 0 } as const;
      });
      if (adminHall && hallStatus === 'resolved') categories.sort((a,b) => b.resolvedAt-a.resolvedAt);
      const matching = categories.filter(row => dispatchView === "hall"
        ? hallStatus === "all" || row.category === hallStatus || ((hallStatus === 'reply' || hallStatus === 'resolved') && !!row[hallStatus])
        : group === "all" || row.personalGroup === group).map(row => row.order);
      const batch = matching.slice(paging.offset, paging.offset + pageSize);
      const linked = orders.find(order => order.id === request.nextUrl.searchParams.get("order"));
      const detailOnlyId = linked && !batch.includes(linked) ? linked.id : undefined;
      if (detailOnlyId && linked) batch.push(linked);
      return NextResponse.json({ success: true, counts: getDispatchCounts(categories), detailOnlyId, hasMore: matching.length > paging.offset + pageSize, data: batch.map(order => {
        const assignmentMode = previewDispatchAssignmentMode(order, afterSalePlans.has(order.id));
        const afterSaleAssignment = assignmentMode.afterSaleOnly && order.afterSalePreference
          ? {...order.afterSalePreference, artist:names.get(order.afterSalePreference.artistId) ?? null} : undefined;
        return {
        ...dispatchOrderFields(order), ...deliveryPreviewFields(order, histories.get(order.id)),
        ...(!order.deliveredAt && ['pending_assignment','in_progress'].includes(order.status) &&
          ((dispatchView === 'mine' && order.userId === actor.id) || dispatchView === 'accepted' ||
            (dispatchView === 'hall' && canDeliverDispatchOrders(actor) && canDeliverDispatchOrder(order, actor))) &&
          {requirementsRevision: order.requirementsRevision}),
        ...(staff && {
          assignmentVersion: order.assignmentVersion ?? 0,
          assignmentArtist: order.designerUserId ? names.get(order.designerUserId) ?? null : null,
          ...assignmentMode,
          ...(afterSaleAssignment && {afterSaleAssignment}),
          canAssign: assignmentMode.canAssign && mayReviewOrder({reviewerId:order.reviewerId ?? null}, actor),
          canClaimAndAssign: adminHall && !actor.isAdmin && !!actor.isReviewer && !order.reviewerId && assignmentMode.canAssign,
        }),
        ...((order.userId === actor.id || staff) && {cancellationHistory:order.cancellationHistory?.map(({action,reason,at})=>({action,reason,at}))}),
        ...(adminHall && hallStatus === 'resolved' && order.id !== detailOnlyId && (() => { const row = categories.find(item => item.order.id === order.id); return row?.resolved ? {resolvedTicketNo:row.resolvedTicketNo,resolvedTicketCount:row.resolvedTicketCount} : {}; })()),
        ...(staff && {reviewOwnership:reviewOwnership({...order,reviewerId:order.reviewerId ?? null,reviewerClaimedAt:order.reviewerClaimedAt ?? null},actor)}),
      ...(!mayViewConversation && {hasOrderConversation:undefined}), designerAccount: order.designerUserId ? names.get(order.designerUserId) : undefined, buyerAccount: staff ? names.get(order.userId) : undefined, buyerName: staff ? names.get(order.userId)?.name : undefined, hasAfterSale: afterSale.has(order.id),
      }; }), preview: true, serverTime: new Date().toISOString() });
    }
    console.error("[Dispatch] 查询用户派单失败", error);
    return NextResponse.json({ success: false, message: safeMessage(error) }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  let actor;
  try {
    actor = await getDispatchActor(request);
  } catch (error) {
    console.error("[Dispatch] 读取当前用户权限失败", error);
    return NextResponse.json({ success: false, message: "派单暂时无法处理" }, { status: 500 });
  }
  if (!actor) return NextResponse.json({ success: false, message: "请先登录" }, { status: 401 });
  if (!canAccessDispatchView(actor, "mine")) return NextResponse.json({ success: false, message: "画师账号不能发布派单需求" }, { status: 403 });
  try {
    const body = await request.json().catch(() => ({}));
    if (!Number.isSafeInteger(body.expectedCents) || typeof body.requestId !== "string" || !/^[a-f0-9-]{36}$/i.test(body.requestId)) {
      return NextResponse.json({ message: "请刷新并确认派单实付金额" }, { status: 400 });
    }
    const input = normalizeDispatchOrderInput(body, actor.id);
    if (input.materialTemplate && "key" in input.materialTemplate) await assertAliyunOSSObjectExists(input.materialTemplate.key);
    const attachmentUrls = [...input.sourceImageUrls, ...input.hollowAttachments.map((item) => item.url), ...input.noteAttachments.map((item) => item.url)];
    const allowPreviewAssets = isLocalDispatchPreviewRequest(request.nextUrl);
    if (attachmentUrls.some((url) => !isAllowedDispatchAssetUrl(url, allowPreviewAssets))) {
      return NextResponse.json({ success: false, message: "图片或附件需先上传到本站" }, { status: 400 });
    }
    const order = actor.preview && allowPreviewAssets
      ? await createPreviewDispatchOrder(actor.id, input, body.expectedCents, body.requestId)
      : await dispatchOrderManager.create(actor.id, input, body.expectedCents, body.requestId);
    if (!order) return NextResponse.json({ success: false, message: "派单暂时无法加载" }, { status: 503 });
    const versions = !order.comparisonImageUrl ? [] : actor.preview
      ? await previewPublishedVersions(order.id) : await dispatchOrderManager.deliveryImages(order.id);
    const version = versions.reduce((latest, row) => Math.max(latest, row.version), 0);
    return NextResponse.json({ success: true, data: { ...dispatchOrderFields(order),
      comparisonImageUrl: deliveryImageUrl(order.id, version, order.comparisonImageUrl) } });
  } catch (error) {
    console.error("[Dispatch] 创建派单失败", error);
    return NextResponse.json({ success: false, message: safeMessage(error) }, { status: /^(实付金额|钻石余额|请|手机壳材质|交付时效|图片地址|图片或附件|附件信息|未选择)/.test(error instanceof Error ? error.message : "") ? 400 : 500 });
  }
}
