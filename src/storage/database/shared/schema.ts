import {
  check,
  mysqlTable,
  index,
  uniqueIndex,
  varchar,
  text,
  int,
  boolean,
  timestamp,
  datetime,
  json,
  decimal,
} from "drizzle-orm/mysql-core";
import { createSchemaFactory } from "drizzle-zod";
import { sql } from "drizzle-orm";
import { z } from "zod";

const { createInsertSchema: createCoercedInsertSchema } = createSchemaFactory({
  coerce: { date: true },
});

export const users = mysqlTable(
  "users",
  {
    id: varchar("id", { length: 36 }).primaryKey().notNull(),
    username: varchar("username", { length: 50 }).notNull(),
    email: varchar("email", { length: 255 }),
    phone: varchar("phone", { length: 11 }),
    password: text("password").notNull(),
    avatar: text("avatar"),
    points: int("points").default(100).notNull(),
    isAdmin: boolean("is_admin").default(false).notNull(),
    isReviewer: boolean("is_reviewer").default(false).notNull(),
    isDesigner: boolean("is_designer").default(false).notNull(),
    isActive: boolean("is_active").default(true).notNull(),
    createdAt: timestamp("created_at", { mode: "string" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "string" }),
  },
  (table) => [
    check("users_single_identity", sql`${table.isAdmin} + ${table.isReviewer} + ${table.isDesigner} <= 1`),
    index("users_phone_idx").on(table.phone),
    index("users_email_idx").on(table.email),
    uniqueIndex("users_phone_unique").on(table.phone),
    uniqueIndex("users_email_unique").on(table.email),
  ]
);

export const insertUserSchema = createCoercedInsertSchema(users).pick({
  username: true,
  email: true,
  phone: true,
  password: true,
  avatar: true,
  points: true,
});

export const updateUserSchema = createCoercedInsertSchema(users)
  .pick({
    username: true,
    email: true,
    phone: true,
    avatar: true,
    points: true,
    isAdmin: true,
    isReviewer: true,
    isDesigner: true,
    isActive: true,
  })
  .partial();

export const transactions = mysqlTable(
  "transactions",
  {
    id: varchar("id", { length: 36 }).primaryKey().notNull(),
    userId: varchar("user_id", { length: 36 }).notNull(),
    orderNumber: varchar("order_number", { length: 50 }).notNull(),
    toolPage: varchar("tool_page", { length: 50 }).notNull(),
    description: text("description").notNull(),
    points: int("points").notNull(),
    actualPoints: int("actual_points").default(0).notNull(),
    remainingPoints: int("remaining_points").notNull(),
    status: varchar("status", { length: 30 }).default("成功").notNull(),
    prompt: text("prompt"),
    requestParams: text("request_params"),
    resultData: text("result_data"),
    psdUrl: varchar("psd_url", { length: 500 }),
    uploadedImage: text("uploaded_image"),
    createdAt: timestamp("created_at", { mode: "string" }).defaultNow().notNull(),
  },
  (table) => [
    index("transactions_user_id_idx").on(table.userId),
    uniqueIndex("transactions_order_number_unique").on(table.orderNumber),
    index("transactions_order_number_idx").on(table.orderNumber),
    index("transactions_user_created_idx").on(table.userId, table.createdAt),
  ]
);

export const chatMessages = mysqlTable(
  "chat_messages",
  {
    id: varchar("id", { length: 36 }).primaryKey().notNull(),
    userId: varchar("user_id", { length: 36 }).notNull(),
    type: varchar("type", { length: 20 }).notNull(),
    content: text("content").notNull(),
    imageUrl: text("image_url"),
    uploadedImages: json("uploaded_images"),
    loading: boolean("loading").default(false).notNull(),
    orderId: varchar("order_id", { length: 50 }),
    createdAt: timestamp("created_at", { mode: "string" }).defaultNow().notNull(),
  },
  (table) => [
    index("chat_messages_user_id_idx").on(table.userId),
    index("chat_messages_created_at_idx").on(table.createdAt),
  ]
);

export const capturedImages = mysqlTable(
  "captured_images",
  {
    id: varchar("id", { length: 36 }).primaryKey().notNull(),
    userId: varchar("user_id", { length: 36 }).notNull(),
    imageUrl: text("image_url").notNull(),
    originalUrl: text("original_url"),
    pageUrl: text("page_url"),
    pageTitle: text("page_title"),
    sourceHost: varchar("source_host", { length: 255 }),
    imageType: varchar("image_type", { length: 20 }).default("main").notNull(),
    folderId: varchar("folder_id", { length: 36 }),
    isFavorite: boolean("is_favorite").default(false).notNull(),
    createdAt: timestamp("created_at", { mode: "string" }).defaultNow().notNull(),
  },
  (table) => [
    index("captured_images_user_created_idx").on(table.userId, table.createdAt),
    index("captured_images_user_folder_idx").on(table.userId, table.folderId),
    index("captured_images_user_favorite_idx").on(table.userId, table.isFavorite),
  ]
);

export const materialFolders = mysqlTable(
  "material_folders",
  {
    id: varchar("id", { length: 36 }).primaryKey().notNull(),
    userId: varchar("user_id", { length: 36 }).notNull(),
    name: varchar("name", { length: 80 }).notNull(),
    sortOrder: int("sort_order").default(0).notNull(),
    createdAt: timestamp("created_at", { mode: "string" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "string" }),
  },
  (table) => [
    index("material_folders_user_idx").on(table.userId),
    uniqueIndex("material_folders_user_name_unique").on(table.userId, table.name),
  ]
);

export const marketItems = mysqlTable(
  "market_items",
  {
    id: varchar("id", { length: 36 }).primaryKey().notNull(),
    sellerId: varchar("seller_id", { length: 36 }).notNull(),
    sourceOrderNumber: varchar("source_order_number", { length: 50 }),
    dispatchOrderId: varchar("dispatch_order_id", { length: 36 }),
    dispatchDeliveryVersion: int("dispatch_delivery_version"),
    sourceImageUrl: text("source_image_url").notNull(),
    previewImageUrl: text("preview_image_url").notNull(),
    thumbnailUrl: text("thumbnail_url"),
    title: varchar("title", { length: 120 }).notNull(),
    description: text("description"),
    category: varchar("category", { length: 50 }).default("手机壳图案").notNull(),
    tags: json("tags"),
    priceCents: int("price_cents"),
    pricePoints: int("price_points").notNull(),
    platformFeeRate: decimal("platform_fee_rate", { precision: 5, scale: 2 }).default("20.00").notNull(),
    status: varchar("status", { length: 20 }).default("pending").notNull(),
    licenseType: varchar("license_type", { length: 30 }).default("standard").notNull(),
    allowCommercialUse: boolean("allow_commercial_use").default(true).notNull(),
    psdUrl: text("psd_url"),
    psdFileName: varchar("psd_file_name", { length: 255 }),
    psdFileSize: int("psd_file_size"),
    psdLayerCount: int("psd_layer_count").default(0).notNull(),
    psdLayers: json("psd_layers"),
    rejectionReason: text("rejection_reason"),
    approvedAt: timestamp("approved_at", { mode: "string" }),
    createdAt: timestamp("created_at", { mode: "string" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "string" }),
  },
  (table) => [
    uniqueIndex("market_dispatch_delivery").on(table.dispatchOrderId, table.dispatchDeliveryVersion),
    index("market_items_status_created_idx").on(table.status, table.createdAt),
    index("market_items_seller_created_idx").on(table.sellerId, table.createdAt),
    index("market_items_source_order_idx").on(table.sourceOrderNumber),
  ]
);

export const marketPurchases = mysqlTable(
  "market_purchases",
  {
    id: varchar("id", { length: 36 }).primaryKey().notNull(),
    itemId: varchar("item_id", { length: 36 }).notNull(),
    buyerId: varchar("buyer_id", { length: 36 }).notNull(),
    sellerId: varchar("seller_id", { length: 36 }).notNull(),
    orderNumber: varchar("order_number", { length: 50 }).notNull(),
    pricePoints: int("price_points").notNull(),
    sellerPoints: int("seller_points").notNull(),
    platformFeePoints: int("platform_fee_points").notNull(),
    buyerRemainingPoints: int("buyer_remaining_points").notNull(),
    sellerRemainingPoints: int("seller_remaining_points").notNull(),
    createdAt: timestamp("created_at", { mode: "string" }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("market_purchases_buyer_item_unique").on(table.buyerId, table.itemId),
    uniqueIndex("market_purchases_order_unique").on(table.orderNumber),
    index("market_purchases_buyer_created_idx").on(table.buyerId, table.createdAt),
    index("market_purchases_seller_created_idx").on(table.sellerId, table.createdAt),
    index("market_purchases_item_idx").on(table.itemId),
  ]
);

export const supportTickets = mysqlTable(
  "support_tickets",
  {
    id: varchar("id", { length: 36 }).primaryKey().notNull(),
    userId: varchar("user_id", { length: 36 }).notNull(),
    type: varchar("type", { length: 40 }).notNull(),
    title: varchar("title", { length: 120 }).notNull(),
    description: text("description").notNull(),
    attachments: json("attachments").$type<{ name: string; url: string; size: number }[] | null>(),
    priority: varchar("priority", { length: 20 }).default("normal").notNull(),
    status: varchar("status", { length: 20 }).default("pending").notNull(),
    relatedOrderNumber: varchar("related_order_number", { length: 80 }),
    pageUrl: text("page_url"),
    contact: varchar("contact", { length: 120 }),
    adminNote: text("admin_note"),
    handledBy: varchar("handled_by", { length: 36 }),
    handledAt: timestamp("handled_at", { mode: "string" }),
    createdAt: timestamp("created_at", { mode: "string" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "string" }),
  },
  (table) => [
    index("support_tickets_user_created_idx").on(table.userId, table.createdAt),
    index("support_tickets_status_priority_idx").on(table.status, table.priority),
    index("support_tickets_created_at_idx").on(table.createdAt),
  ]
);

export const supportReception = mysqlTable('support_reception',{
  ticketId:varchar('ticket_id',{length:36}).primaryKey(),
  due:datetime('due',{mode:'string',fsp:3}),
  state:json('state').$type<import('../supportPilot').SupportState>().notNull(),
},table=>[index('support_reception_due').on(table.due)]);

export const supportMessages = mysqlTable("support_messages", {
  sequence: int("sequence").primaryKey().autoincrement(),
  ticketId: varchar("ticket_id", { length: 36 }).notNull(),
  clientId: varchar("client_id", { length: 36 }).notNull(),
  role: varchar("role", { length: 12 }).$type<"customer" | "staff">().notNull(),
  body: text("body").notNull(),
  attachments: json("attachments").$type<{ name: string; url: string; size: number }[]>(),
  createdAt: timestamp("created_at", { mode: "string" }).defaultNow().notNull(),
}, table => [
  uniqueIndex("support_messages_request").on(table.ticketId, table.clientId),
  index("support_messages_history").on(table.ticketId, table.sequence),
]);

export const dispatchOrders = mysqlTable(
  "dispatch_orders",
  {
    id: varchar("id", { length: 36 }).primaryKey().notNull(),
    orderNumber: varchar("order_number", { length: 50 }).notNull(),
    userId: varchar("user_id", { length: 36 }).notNull(),
    workerScope: varchar("worker_scope", { length: 24 }).$type<"normal" | "development_pilot">().default("normal").notNull(),
    title: varchar("title", { length: 100 }).notNull(),
    sourceImageUrl: text("source_image_url").notNull(),
    sourceImageUrls: json("source_image_urls").$type<string[]>(),
    material: varchar("material", { length: 40 }).notNull(),
    materialTemplate: json("material_template").$type<import("@/lib/dispatchTemplates").MaterialTemplate>(),
    requirementsRevision: varchar("requirements_revision", { length: 64 }).default("0").notNull(),
    serviceState: json('service_state').$type<import('@/lib/dispatchReception').ReceptionState>(),
    serviceDue: datetime('service_due', {mode:'string',fsp:3}),
    interventionMessageId: varchar('intervention_message_id', {length:36}),
    finishConfirmed: boolean('finish_confirmed').default(false).notNull(),
    customMaterial: varchar("custom_material", { length: 60 }),
    hollow: boolean("hollow").default(false).notNull(),
    hollowDetails: text("hollow_details"),
    hollowAttachments: json("hollow_attachments"),
    note: text("note"),
    noteAttachments: json("note_attachments"),
    allowMarketListing: boolean("allow_market_listing"),
    deliveryHours: int("delivery_hours").notNull(),
    status: varchar("status", { length: 30 }).default("pending_assignment").notNull(),
    designerName: varchar("designer_name", { length: 80 }),
    designerUserId: varchar("designer_user_id", { length: 36 }),
    afterSalePreference: json("after_sale_preference").$type<{artistId:string; revision:string;
      autoRepair?:{actorId:string;reviewerId:string|null;jobVersion:number|null;deliveryVersion:number}}>(),
    reviewerId: varchar("reviewer_id", { length: 36 }),
    cancellationHistory: json('cancellation_history').$type<import('@/lib/dispatchCancellation').CancellationEntry[]>(),
    reviewerClaimedAt: datetime("reviewer_claimed_at", {mode:"string", fsp:3}),
    comparisonImageUrl: text("comparison_image_url"),
    sourceFileKey: varchar("source_file_key", { length: 500 }),
    deliveredAt: timestamp("delivered_at", { mode: "string" }),
    confirmedAt: timestamp("confirmed_at", { mode: "string" }),
    createdAt: timestamp("created_at", { mode: "string" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "string" }),
  },
  (table) => [
    uniqueIndex("dispatch_orders_order_number_unique").on(table.orderNumber),
    index("dispatch_orders_user_created_idx").on(table.userId, table.createdAt),
    index("dispatch_orders_status_created_idx").on(table.status, table.createdAt),
  ],
);

export const dispatchDeliveryVersions = mysqlTable(
  "dispatch_delivery_versions",
  {
    orderId: varchar("order_id", {length: 36}).notNull(),
    version: int("version").notNull(),
    designerId: varchar("designer_id", {length: 36}),
    designerName: varchar("designer_name", {length: 80}),
    comparisonImageUrl: text("comparison_image_url"),
    sourceFileKey: varchar("source_file_key", {length: 500}),
    deliveredAt: datetime("delivered_at", {mode: "string", fsp: 3}),
    clientId: varchar("client_id", {length: 64}),
    fingerprint: varchar("fingerprint", {length: 64}),
    buyerMessages: int("buyer_messages").notNull(),
  },
  table => [uniqueIndex("dispatch_delivery_version_unique").on(table.orderId, table.version)],
);

export const dispatchRevisionMessages = mysqlTable(
  "dispatch_revision_messages",
  {
    id: varchar("id", { length: 36 }).primaryKey(),
    orderId: varchar("order_id", { length: 36 }).notNull(),
    senderId: varchar("sender_id", { length: 36 }).notNull(),
    role: varchar("sender_role", { length: 16 }).$type<"buyer" | "designer" | "admin">().notNull(),
    text: text("message_text").notNull(),
    attachments: json("attachments").$type<{ name: string; url: string; size: number }[]>().notNull(),
    beforeDelivery: boolean("before_delivery").notNull().default(false),
    waitMinutes: int('wait_minutes'),
    resumesIntervention: varchar('resumes_intervention', {length:36}),
    afterReceipt: boolean("after_receipt").notNull().default(false),
    ticketNo: int("ticket_no"),
    ticketState: varchar("ticket_state", {length:16}).$type<"open" | "working" | "resolved">(),
    ticketDelivery: int("ticket_delivery"),
    quotedTicket: int("quoted_ticket"),
    resolvesTicket: int("resolves_ticket"),
    clientId: varchar("client_id", { length: 64 }),
    createdAt: datetime("created_at", { mode: "string", fsp: 3 }).notNull(),
  },
  (table) => [
    uniqueIndex("dispatch_revision_client_unique").on(table.orderId, table.senderId, table.clientId),
    index("dispatch_revision_order_time_idx").on(table.orderId, table.createdAt, table.id),
  ],
);

export const insertTransactionSchema = createCoercedInsertSchema(transactions).pick({
  userId: true,
  orderNumber: true,
  toolPage: true,
  description: true,
  points: true,
  actualPoints: true,
  remainingPoints: true,
  status: true,
  prompt: true,
  requestParams: true,
  resultData: true,
  psdUrl: true,
  uploadedImage: true,
});

export const insertChatMessageSchema = createCoercedInsertSchema(chatMessages).pick({
  userId: true,
  type: true,
  content: true,
  imageUrl: true,
  uploadedImages: true,
  loading: true,
  orderId: true,
});

export const insertCapturedImageSchema = createCoercedInsertSchema(capturedImages).pick({
  userId: true,
  imageUrl: true,
  originalUrl: true,
  pageUrl: true,
  pageTitle: true,
  sourceHost: true,
  imageType: true,
  folderId: true,
  isFavorite: true,
});

export const insertMaterialFolderSchema = createCoercedInsertSchema(materialFolders).pick({
  userId: true,
  name: true,
  sortOrder: true,
});

export const insertMarketItemSchema = createCoercedInsertSchema(marketItems).pick({
  sellerId: true,
  sourceOrderNumber: true,
  sourceImageUrl: true,
  previewImageUrl: true,
  thumbnailUrl: true,
  title: true,
  description: true,
  category: true,
  tags: true,
  priceCents: true,
  pricePoints: true,
  platformFeeRate: true,
  status: true,
  licenseType: true,
  allowCommercialUse: true,
  psdUrl: true,
  psdFileName: true,
  psdFileSize: true,
  psdLayerCount: true,
  psdLayers: true,
  rejectionReason: true,
});

export const insertSupportTicketSchema = createCoercedInsertSchema(supportTickets).pick({
  userId: true,
  type: true,
  title: true,
  description: true,
  attachments: true,
  priority: true,
  status: true,
  relatedOrderNumber: true,
  pageUrl: true,
  contact: true,
  adminNote: true,
  handledBy: true,
  handledAt: true,
});

export type User = typeof users.$inferSelect;
export type InsertUser = z.infer<typeof insertUserSchema>;
export type UpdateUser = z.infer<typeof updateUserSchema>;
export type Transaction = typeof transactions.$inferSelect;
export type InsertTransaction = z.infer<typeof insertTransactionSchema>;
export type ChatMessage = typeof chatMessages.$inferSelect;
export type InsertChatMessage = z.infer<typeof insertChatMessageSchema>;
export type CapturedImage = typeof capturedImages.$inferSelect;
export type InsertCapturedImage = z.infer<typeof insertCapturedImageSchema>;
export type MaterialFolder = typeof materialFolders.$inferSelect;
export type InsertMaterialFolder = z.infer<typeof insertMaterialFolderSchema>;
export type MarketItem = typeof marketItems.$inferSelect;
export type InsertMarketItem = z.infer<typeof insertMarketItemSchema>;
export type MarketPurchase = typeof marketPurchases.$inferSelect;
export type SupportTicket = typeof supportTickets.$inferSelect;
export type InsertSupportTicket = z.infer<typeof insertSupportTicketSchema>;
export type DispatchOrder = typeof dispatchOrders.$inferSelect;
