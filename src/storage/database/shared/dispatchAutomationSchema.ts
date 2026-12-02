import { boolean, datetime, index, int, json, mysqlTable, text, uniqueIndex, varchar } from "drizzle-orm/mysql-core";
import type { DispatchRevisionAttachment } from "@/lib/dispatchRevision";

export type ReviewScreenshot = { name: string; size: number; key: string };

export type AutomationStatus = "queued" | "processing" | "review" | "approved" | "failed";

export const automationSettings = mysqlTable("dispatch_automation_settings", {
  id: int("id").primaryKey(),
  enabled: boolean("enabled").default(true).notNull(),
  startHour: int("start_hour").default(0).notNull(),
  endHour: int("end_hour").default(0).notNull(),
  capacity: int("capacity").default(1).notNull(),
  urgent9: boolean("urgent_9h").default(false).notNull(),
  urgent3: boolean("urgent_3h").default(false).notNull(),
  updatedBy: varchar("updated_by", { length: 36 }),
  updatedAt: datetime("updated_at", { mode: "string", fsp: 3 }),
});

export const automationJobs = mysqlTable("dispatch_automation_jobs", {
  id: varchar("id", { length: 36 }).primaryKey(),
  orderId: varchar("order_id", { length: 36 }).notNull(),
  status: varchar("status", { length: 16 }).$type<AutomationStatus>().notNull(),
  version: int("version").notNull(),
  attempt: int("attempt").notNull(),
  leaseRound: int("lease_round").notNull(),
  lease: varchar("lease", { length: 36 }),
  leaseExpiresAt: datetime("lease_expires_at", { mode: "string", fsp: 3 }),
  revisionNote: text("revision_note").notNull(),
  revisionAttachments: json("revision_attachments").$type<(DispatchRevisionAttachment | ReviewScreenshot)[]>(),
  error: text("error"),
  effectKey: varchar("effect_key", { length: 500 }),
  psdKey: varchar("psd_key", { length: 500 }),
  comparisonKey: varchar("comparison_key", { length: 500 }),
  checks: json("checks_json").$type<Record<string, unknown>>(),
  updatedAt: datetime("updated_at", { mode: "string", fsp: 3 }).notNull(),
}, table => [uniqueIndex("dispatch_automation_order").on(table.orderId),
  index("dispatch_automation_queue").on(table.status, table.leaseExpiresAt)]);

export const automationApprovals = mysqlTable("dispatch_automation_approvals", {
  orderId: varchar("order_id", { length: 36 }).notNull(),
  version: int("review_version").notNull(),
  reviewerId: varchar("reviewer_id", { length: 36 }).notNull(),
  approvedAt: datetime("approved_at", { mode: "string", fsp: 3 }).notNull(),
  deliveryVersion: int("delivery_version").notNull(),
  effectKey: varchar("effect_key", { length: 500 }).notNull(),
}, table => [uniqueIndex("dispatch_approved_review").on(table.orderId, table.version),
  uniqueIndex("dispatch_approved_delivery").on(table.orderId, table.deliveryVersion)]);

export const automationReviewMessages = mysqlTable("dispatch_automation_review_messages", {
  jobId: varchar("job_id", { length: 36 }).notNull(),
  version: int("review_version").notNull(),
  reviewerId: varchar("reviewer_id", { length: 36 }).notNull(),
  note: text("note").notNull(),
  attachments: json("attachments").$type<ReviewScreenshot[]>().notNull(),
  createdAt: datetime("created_at", { mode: "string", fsp: 3 }).notNull(),
}, table => [uniqueIndex("dispatch_review_message_version").on(table.jobId, table.version)]);
