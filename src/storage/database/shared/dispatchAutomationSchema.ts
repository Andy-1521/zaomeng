import { boolean, datetime, index, int, json, mysqlTable, primaryKey, text, uniqueIndex, varchar } from "drizzle-orm/mysql-core";
import type { ArtistCheckId } from "@/lib/dispatchArtistChecks";
import type { ArtistUsage } from '@/lib/dispatchArtistUsage';
import type { StationActivity } from "@/lib/dispatchAutoClaimStatus";
import type { WorkerStage } from "@/lib/dispatchWorkerStage";
import type { DispatchRevisionAttachment } from "@/lib/dispatchRevision";

export type ReviewScreenshot = { name: string; size: number; key: string };

export type ArtworkIssue = { nextStep: string; images: { name: string; key: string }[] };

export type AutomationStatus = "queued" | "processing" | "review" | "approved" | "failed" | "closed";

export const automationSettings = mysqlTable("dispatch_automation_settings", {
  id: int("id").primaryKey(),
  enabled: boolean("enabled").default(true).notNull(),
  startHour: int("start_hour").default(0).notNull(),
  endHour: int("end_hour").default(0).notNull(),
  capacity: int("capacity").default(1).notNull(),
  urgent9: boolean("urgent_9h").default(false).notNull(),
  urgent3: boolean("urgent_3h").default(false).notNull(),
  lastPollAt: datetime("worker_poll_at", {mode: "string", fsp: 3}),
  trialPollAt: datetime("trial_poll_at", {mode: "string", fsp: 3}),
  stationOwner: varchar('station_owner', { length: 8 }).$type<'legacy'|'paused'|'windows'>().default('legacy').notNull(),
  pausedFrom: varchar('station_paused_from', { length: 8 }).$type<'legacy'|'windows'>(),
  station: json("station_json").$type<Omit<StationActivity, 'ageMs' | 'lastIssue'>>(),
  stationAt: datetime("station_at", {mode: "string", fsp: 3}),
  stationIssue: varchar("station_issue", {length: 16}).$type<NonNullable<StationActivity['lastIssue']>['state']>(),
  stationIssueAt: datetime("station_issue_at", {mode: "string", fsp: 3}),
  updatedBy: varchar("updated_by", { length: 36 }),
  updatedAt: datetime("updated_at", { mode: "string", fsp: 3 }),
});

export const artistUsage = mysqlTable('dispatch_artist_usage', {
  jobId: varchar('job_id', { length: 36 }).notNull(),
  attempt: int('attempt').notNull(),
  usage: json('usage_json').$type<ArtistUsage>().notNull(),
  complete: boolean('complete').notNull(),
}, table => [primaryKey({columns: [table.jobId, table.attempt]})]);

export const automationJobs = mysqlTable("dispatch_automation_jobs", {
  id: varchar("id", { length: 36 }).primaryKey(),
  orderId: varchar("order_id", { length: 36 }).notNull(),
  status: varchar("status", { length: 16 }).$type<AutomationStatus>().notNull(),
  version: int("version").notNull(),
  round: int("revision_round"),
  mode: varchar("production_mode",{length:16}).$type<"automation"|"manual">().default("automation").notNull(),
  singleReview: boolean("single_review").default(false).notNull(),
  productionArtistId: varchar("production_artist_id", {length: 36}),
  attempt: int("attempt").notNull(),
  leaseRound: int("lease_round").notNull(),
  lease: varchar("lease", { length: 36 }),
  leaseExpiresAt: datetime("lease_expires_at", { mode: "string", fsp: 3 }),
  workerStage: varchar("worker_stage", {length: 20}).$type<WorkerStage>(),
  workerProgressAt: datetime("worker_progress_at", {mode: "string", fsp: 3}),
  questionId: varchar('question_id',{length:36}),
  replyUntil: datetime('reply_until',{mode:'string',fsp:3}),
  revisionNote: text("revision_note").notNull(),
  revisionAttachments: json("revision_attachments").$type<(DispatchRevisionAttachment | ReviewScreenshot)[]>(),
  error: text("error"),
  issue: json("issue_json").$type<ArtworkIssue>(),
  effectKey: varchar("effect_key", { length: 500 }),
  psdKey: varchar("psd_key", { length: 500 }),
  comparisonKey: varchar("comparison_key", { length: 500 }),
  checks: json("checks_json").$type<Record<string, unknown>>(),
  updatedAt: datetime("updated_at", { mode: "string", fsp: 3 }).notNull(),
}, table => [uniqueIndex("dispatch_automation_order").on(table.orderId),
  index("dispatch_automation_queue").on(table.status, table.leaseExpiresAt)]);

export const artworkFailures = mysqlTable("dispatch_artwork_failures", {
  jobId: varchar("job_id", {length:36}).notNull(), version: int("review_version").notNull(),
  round: int("revision_round"), reason: text("reason").notNull(),
  issue: json("issue_json").$type<ArtworkIssue>(),
  failedAt: datetime("failed_at",{mode:"string",fsp:3}).notNull(),
  action: varchar("action",{length:16}).$type<"retry"|"revise"|"replace"|"reassign"|"close">().notNull(),
  handledAt: datetime("handled_at",{mode:"string",fsp:3}).notNull(),
}, table => [primaryKey({columns:[table.jobId,table.version]})]);

export const automationApprovals = mysqlTable("dispatch_automation_approvals", {
  orderId: varchar("order_id", { length: 36 }).notNull(),
  version: int("review_version").notNull(),
  reviewerId: varchar("reviewer_id", { length: 36 }).notNull(),
  selectedVersion: int("selected_version"),
  approvedAt: datetime("approved_at", { mode: "string", fsp: 3 }).notNull(),
  deliveryVersion: int("delivery_version").notNull(),
  effectKey: varchar("effect_key", { length: 500 }).notNull(),
}, table => [uniqueIndex("dispatch_approved_review").on(table.orderId, table.version),
  uniqueIndex("dispatch_approved_delivery").on(table.orderId, table.deliveryVersion)]);

export const automationReviewMessages = mysqlTable("dispatch_automation_review_messages", {
  checkArtistId: varchar("check_artist_id", { length: 36 }),
  artistCheck: varchar("artist_check", { length: 32 }).$type<ArtistCheckId>(),
  kind: varchar("message_kind",{length:16}).$type<"revise"|"revise_layers"|"supplement"|"reassign"|"plate"|"buyer">().default("revise").notNull(),
  jobId: varchar("job_id", { length: 36 }).notNull(),
  version: int("review_version").notNull(),
  reviewerId: varchar("reviewer_id", { length: 96 }).notNull(),
  note: text("note").notNull(),
  attachments: json("attachments").$type<ReviewScreenshot[]>().notNull(),
  createdAt: datetime("created_at", { mode: "string", fsp: 3 }).notNull(),
}, table => [uniqueIndex("dispatch_review_message_version").on(table.jobId, table.version),
  index("dispatch_artist_check").on(table.checkArtistId, table.artistCheck)]);

export const automationDrafts = mysqlTable("dispatch_automation_drafts", {
  jobId: varchar("job_id", { length: 36 }).notNull(),
  submittedById: varchar("submitted_by_id", { length: 36 }),
  version: int("review_version").notNull(),
  round: int("revision_round"),
  fileVersion: int("file_version"),
  clientId:varchar("client_id",{length:36}), fingerprint:varchar("fingerprint",{length:64}),
  source: varchar("source", { length: 16 }).$type<"worker" | "replacement" | "legacy" | "artist">().notNull(),
  effectKey: varchar("effect_key", { length: 500 }).notNull(),
  psdKey: varchar("psd_key", { length: 500 }),
  comparisonKey: varchar("comparison_key", { length: 500 }),
  checks: json("checks_json").$type<Record<string, unknown>>(),
  createdAt: datetime("created_at", { mode: "string", fsp: 3 }),
}, table => [uniqueIndex("dispatch_draft_version").on(table.jobId, table.version),
  uniqueIndex("dispatch_round_file").on(table.jobId, table.round, table.fileVersion), uniqueIndex("dispatch_draft_request").on(table.jobId,table.clientId)]);

export const afterSaleWork = mysqlTable("dispatch_after_sale_work", {
  checkArtistId:varchar("check_artist_id",{length:36}), artistCheck:varchar("artist_check",{length:32}).$type<ArtistCheckId>(),
  orderId:varchar("order_id",{length:36}).notNull(), jobId:varchar("job_id",{length:36}).notNull(),
  clientId:varchar("client_id",{length:36}).notNull(), actorId:varchar("actor_id",{length:36}).notNull(),
  ticketNo:int("ticket_no"), deliveryVersion:int("delivery_version").notNull(), jobVersion:int("job_version").notNull(),
  buyerMessages:int("buyer_messages").notNull(), note:text("note").notNull(), attachments:json("attachments").$type<ReviewScreenshot[]>().notNull(),
  fingerprint:varchar("fingerprint",{length:64}).notNull(), createdAt:datetime("created_at",{mode:"string",fsp:3}).notNull(),
}, t=>[index("dispatch_after_sale_artist_check").on(t.checkArtistId,t.artistCheck), uniqueIndex("dispatch_after_sale_round").on(t.orderId,t.deliveryVersion,t.jobVersion), uniqueIndex("dispatch_after_sale_request").on(t.orderId,t.clientId)]);

export const afterSaleStarts = mysqlTable('dispatch_after_sale_starts', {
  jobId: varchar('job_id', {length:36}).notNull(),
  version: int('job_version').notNull(),
  artistId: varchar('artist_id', {length:96}).notNull(),
  plate: boolean('plate').notNull(),
  startedAt: datetime('started_at',{mode:'string',fsp:3}).notNull(),
}, t => [primaryKey({columns:[t.jobId,t.version]})]);

export const artistReleases = mysqlTable("dispatch_artist_releases", {
  id: varchar("id", { length: 36 }).primaryKey(),
  orderId: varchar("order_id", { length: 36 }).notNull(),
  artistId: varchar("artist_id", { length: 96 }).notNull(),
  artistName: varchar("artist_name", { length: 100 }).notNull(),
  reason: varchar("reason", { length: 300 }).notNull(),
  createdAt: datetime("created_at", { mode: "string", fsp: 3 }),
}, table => [index("dispatch_release_order").on(table.orderId, table.createdAt)]);
