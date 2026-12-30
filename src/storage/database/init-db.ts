/**
 * 数据库初始化脚本
 * 创建 MySQL 所需表结构
 */

import { getDb, getMysqlPool } from "./client";
import { sql } from "drizzle-orm";
import type { RowDataPacket } from "mysql2/promise";

let initialized = false;

async function ensureColumn(tableName: string, columnName: string, alterSql: string) {
  const pool = await getMysqlPool();
  const [rows] = await pool.query(
    `
      SELECT COUNT(*) AS count
      FROM information_schema.columns
      WHERE table_schema = DATABASE()
        AND table_name = ?
        AND column_name = ?
    `,
    [tableName, columnName]
  );

  if (Number((rows as Array<{ count?: number }>)[0]?.count ?? 0) === 0) {
    await pool.query(alterSql);
  }
}

async function ensureIndex(tableName: string, indexName: string, createSql: string) {
  const pool = await getMysqlPool();
  const [rows] = await pool.query(
    `
      SELECT COUNT(*) AS count
      FROM information_schema.statistics
      WHERE table_schema = DATABASE()
        AND table_name = ?
        AND index_name = ?
    `,
    [tableName, indexName]
  );

  if (Number((rows as Array<{ count?: number }>)[0]?.count ?? 0) === 0) {
    await pool.query(createSql);
  }
}

export async function initializeAfterSaleStarts() {
  const db = await getDb();
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS dispatch_after_sale_starts (
      job_id VARCHAR(36) NOT NULL, job_version INT NOT NULL, artist_id VARCHAR(96) NOT NULL,
      plate BOOLEAN NOT NULL, started_at DATETIME(3) NOT NULL, PRIMARY KEY(job_id, job_version)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
}

export async function initializeDispatchTicketRecords() {
  await initializeAfterSaleStarts();
  await ensureColumn('dispatch_after_sale_work', 'ticket_no', 'ALTER TABLE dispatch_after_sale_work ADD COLUMN ticket_no INT NULL');
  await ensureColumn('dispatch_after_sale_work','check_artist_id','ALTER TABLE dispatch_after_sale_work ADD COLUMN check_artist_id VARCHAR(36) NULL');
  await ensureColumn('dispatch_after_sale_work','artist_check','ALTER TABLE dispatch_after_sale_work ADD COLUMN artist_check VARCHAR(32) NULL');
  await ensureIndex('dispatch_after_sale_work','dispatch_after_sale_artist_check','CREATE INDEX dispatch_after_sale_artist_check ON dispatch_after_sale_work(check_artist_id,artist_check)');
  const table = 'dispatch_revision_messages';
  await ensureColumn(table, 'before_delivery', 'ALTER TABLE dispatch_revision_messages ADD COLUMN before_delivery BOOLEAN NOT NULL DEFAULT FALSE');
  await ensureColumn(table, 'wait_minutes', 'ALTER TABLE dispatch_revision_messages ADD COLUMN wait_minutes INT NULL');
  await ensureColumn(table, 'resumes_intervention', 'ALTER TABLE dispatch_revision_messages ADD COLUMN resumes_intervention VARCHAR(36) NULL');
  await ensureColumn(table, 'after_receipt', 'ALTER TABLE dispatch_revision_messages ADD COLUMN after_receipt BOOLEAN NOT NULL DEFAULT FALSE');
  await ensureColumn(table, 'ticket_no', 'ALTER TABLE dispatch_revision_messages ADD COLUMN ticket_no INT NULL');
  await ensureColumn(table, 'ticket_state', 'ALTER TABLE dispatch_revision_messages ADD COLUMN ticket_state VARCHAR(16) NULL');
  await ensureColumn(table, 'ticket_delivery', 'ALTER TABLE dispatch_revision_messages ADD COLUMN ticket_delivery INT NULL');
  await ensureColumn(table, 'quoted_ticket', 'ALTER TABLE dispatch_revision_messages ADD COLUMN quoted_ticket INT NULL');
  await ensureColumn(table, 'resolves_ticket', 'ALTER TABLE dispatch_revision_messages ADD COLUMN resolves_ticket INT NULL');
  await ensureIndex(table, 'dispatch_ticket_number', 'CREATE UNIQUE INDEX dispatch_ticket_number ON dispatch_revision_messages(order_id,ticket_no)');
}

export async function initializeReviewConversation() {
  // Imported preview users may have longer identifiers than the original UUID-only tables.
  const pool = await getMysqlPool();
  const [columns] = await pool.query(
    "SELECT character_maximum_length AS width FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='dispatch_automation_review_messages' AND column_name='reviewer_id'"
  );
  if (Number((columns as {width:number}[])[0]?.width) < 96) {
    await pool.query("ALTER TABLE dispatch_automation_review_messages MODIFY reviewer_id VARCHAR(96) NOT NULL");
  }
  const messages = 'dispatch_automation_review_messages';
  await ensureColumn(messages, 'check_artist_id', 'ALTER TABLE dispatch_automation_review_messages ADD COLUMN check_artist_id VARCHAR(36) NULL');
  await ensureColumn(messages, 'artist_check', 'ALTER TABLE dispatch_automation_review_messages ADD COLUMN artist_check VARCHAR(32) NULL');
  await ensureIndex(messages, 'dispatch_artist_check', 'CREATE INDEX dispatch_artist_check ON dispatch_automation_review_messages(check_artist_id,artist_check)');
  await ensureColumn('dispatch_automation_approvals','selected_version','ALTER TABLE dispatch_automation_approvals ADD COLUMN selected_version INT NULL');
  await ensureColumn('dispatch_automation_review_messages','message_kind',"ALTER TABLE dispatch_automation_review_messages ADD COLUMN message_kind VARCHAR(16) NOT NULL DEFAULT 'revise'");
}

export async function initializeArtistUsage() {
  const db = await getDb();
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS dispatch_artist_usage (
      job_id VARCHAR(36) NOT NULL, attempt INT NOT NULL, usage_json JSON NOT NULL, complete BOOLEAN NOT NULL,
      PRIMARY KEY (job_id, attempt)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
}

export async function initializeWorkerProgress() {
  await ensureColumn('dispatch_automation_jobs', 'single_review', 'ALTER TABLE dispatch_automation_jobs ADD COLUMN single_review BOOLEAN NOT NULL DEFAULT FALSE');
  await ensureColumn('dispatch_automation_settings', 'worker_poll_at', 'ALTER TABLE dispatch_automation_settings ADD COLUMN worker_poll_at DATETIME(3) NULL');
  await ensureColumn('dispatch_automation_settings', 'trial_poll_at', 'ALTER TABLE dispatch_automation_settings ADD COLUMN trial_poll_at DATETIME(3) NULL');
  await ensureColumn('dispatch_automation_settings', 'station_json', 'ALTER TABLE dispatch_automation_settings ADD COLUMN station_json JSON NULL');
  await ensureColumn('dispatch_automation_settings', 'station_at', 'ALTER TABLE dispatch_automation_settings ADD COLUMN station_at DATETIME(3) NULL');
  await ensureColumn('dispatch_automation_settings', 'station_issue', 'ALTER TABLE dispatch_automation_settings ADD COLUMN station_issue VARCHAR(16) NULL');
  await ensureColumn('dispatch_automation_settings', 'station_issue_at', 'ALTER TABLE dispatch_automation_settings ADD COLUMN station_issue_at DATETIME(3) NULL');
  await ensureColumn('dispatch_automation_settings', 'station_owner', "ALTER TABLE dispatch_automation_settings ADD COLUMN station_owner VARCHAR(8) NOT NULL DEFAULT 'legacy'");
  await ensureColumn('dispatch_automation_settings', 'station_paused_from', 'ALTER TABLE dispatch_automation_settings ADD COLUMN station_paused_from VARCHAR(8) NULL');
  await ensureColumn('dispatch_automation_jobs', 'worker_stage', 'ALTER TABLE dispatch_automation_jobs ADD COLUMN worker_stage VARCHAR(20) NULL');
  await ensureColumn('dispatch_automation_jobs', 'worker_progress_at', 'ALTER TABLE dispatch_automation_jobs ADD COLUMN worker_progress_at DATETIME(3) NULL');
  await ensureColumn('dispatch_automation_jobs', 'question_id', 'ALTER TABLE dispatch_automation_jobs ADD COLUMN question_id VARCHAR(36) NULL');
  await ensureColumn('dispatch_automation_jobs', 'reply_until', 'ALTER TABLE dispatch_automation_jobs ADD COLUMN reply_until DATETIME(3) NULL');
}

export async function initializeArtworkFailureHistory() {
  const db = await getDb();
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS dispatch_artwork_failures (
      job_id VARCHAR(36) NOT NULL, review_version INT NOT NULL, revision_round INT NULL,
      reason TEXT NOT NULL, failed_at DATETIME(3) NOT NULL, action VARCHAR(16) NOT NULL,
      handled_at DATETIME(3) NOT NULL, PRIMARY KEY(job_id,review_version)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
}

export async function initializeArtworkIssueColumns() {
  for (const table of ['dispatch_automation_jobs', 'dispatch_artwork_failures']) {
    await ensureColumn(table, 'issue_json', `ALTER TABLE ${table} ADD COLUMN issue_json JSON NULL`);
  }
}

export async function initializeArtworkDraftArchive() {
  const db = await getDb();
  await ensureColumn('dispatch_automation_jobs', 'production_artist_id', 'ALTER TABLE dispatch_automation_jobs ADD COLUMN production_artist_id VARCHAR(36) NULL');
  await ensureColumn('dispatch_automation_jobs', 'production_mode', "ALTER TABLE dispatch_automation_jobs ADD COLUMN production_mode VARCHAR(16) NOT NULL DEFAULT 'automation'");
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS dispatch_after_sale_work (
      order_id VARCHAR(36) NOT NULL, job_id VARCHAR(36) NOT NULL, client_id VARCHAR(36) NOT NULL, actor_id VARCHAR(36) NOT NULL,
      delivery_version INT NOT NULL, job_version INT NOT NULL, buyer_messages INT NOT NULL, note TEXT NOT NULL, attachments JSON NOT NULL,
      fingerprint VARCHAR(64) NOT NULL, created_at DATETIME(3) NOT NULL,
      UNIQUE KEY dispatch_after_sale_round(order_id,delivery_version,job_version), UNIQUE KEY dispatch_after_sale_request(order_id,client_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  const pool = await getMysqlPool();
  const [oldIndex] = await pool.query("SHOW INDEX FROM dispatch_after_sale_work WHERE Key_name = 'dispatch_after_sale_decision'");
  if ((oldIndex as unknown[]).length) {
    await pool.query("ALTER TABLE dispatch_after_sale_work DROP INDEX dispatch_after_sale_decision, ADD UNIQUE INDEX dispatch_after_sale_round(order_id,delivery_version,job_version)");
  }
  await ensureColumn('dispatch_automation_jobs', 'revision_round', 'ALTER TABLE dispatch_automation_jobs ADD COLUMN revision_round INT NULL');
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS dispatch_automation_drafts (
      job_id VARCHAR(36) NOT NULL, review_version INT NOT NULL, revision_round INT NULL, file_version INT NULL,
      source VARCHAR(16) NOT NULL, effect_key VARCHAR(500) NOT NULL, psd_key VARCHAR(500) NULL,
      comparison_key VARCHAR(500) NULL, checks_json JSON NULL, created_at DATETIME(3) NULL,
      UNIQUE KEY dispatch_draft_version (job_id, review_version),
      UNIQUE KEY dispatch_round_file (job_id, revision_round, file_version)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  const [draftPsdColumn] = await pool.query<RowDataPacket[]>("SHOW COLUMNS FROM dispatch_automation_drafts LIKE 'psd_key'");
  if (draftPsdColumn[0]?.Null === "NO") await pool.query("ALTER TABLE dispatch_automation_drafts MODIFY psd_key VARCHAR(500) NULL");
  await ensureColumn('dispatch_automation_drafts','client_id','ALTER TABLE dispatch_automation_drafts ADD COLUMN client_id VARCHAR(36) NULL');
  await ensureColumn('dispatch_automation_drafts','fingerprint','ALTER TABLE dispatch_automation_drafts ADD COLUMN fingerprint VARCHAR(64) NULL');
  await ensureColumn('dispatch_automation_drafts','submitted_by_id','ALTER TABLE dispatch_automation_drafts ADD COLUMN submitted_by_id VARCHAR(36) NULL');
  await ensureIndex('dispatch_automation_drafts','dispatch_draft_request','CREATE UNIQUE INDEX dispatch_draft_request ON dispatch_automation_drafts(job_id,client_id)');
  // Only the live review has a known exact submission timestamp. Approval overwrites updated_at.
  await db.execute(sql`
    INSERT INTO dispatch_automation_drafts (job_id,review_version,source,effect_key,psd_key,comparison_key,checks_json,created_at)
    SELECT j.id,j.version,'legacy',j.effect_key,j.psd_key,j.comparison_key,j.checks_json,
      IF(j.status='review',j.updated_at,NULL)
    FROM dispatch_automation_jobs j
    WHERE j.status IN ('review','approved') AND j.effect_key IS NOT NULL AND j.psd_key IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM dispatch_automation_approvals a WHERE a.order_id=j.order_id AND a.review_version=j.version AND a.selected_version<>j.version)
      AND NOT EXISTS (SELECT 1 FROM dispatch_automation_drafts s WHERE s.job_id=j.id AND s.review_version=j.version)
    ON DUPLICATE KEY UPDATE job_id=dispatch_automation_drafts.job_id
  `);
  // Approved deliveries retain an exact effect/PSD pair even after the worker starts another revision.
  await db.execute(sql`
    INSERT INTO dispatch_automation_drafts (job_id,review_version,source,effect_key,psd_key)
    SELECT j.id,COALESCE(a.selected_version,a.review_version),'legacy',a.effect_key,d.source_file_key
    FROM dispatch_automation_approvals a JOIN dispatch_automation_jobs j ON j.order_id=a.order_id
    JOIN dispatch_delivery_versions d ON d.order_id=a.order_id AND d.version=a.delivery_version
    WHERE d.source_file_key IS NOT NULL AND NOT EXISTS
      (SELECT 1 FROM dispatch_automation_drafts s WHERE s.job_id=j.id AND s.review_version=COALESCE(a.selected_version,a.review_version))
    ON DUPLICATE KEY UPDATE job_id=dispatch_automation_drafts.job_id
  `);
}

export async function initializeAccountWorkRole() {
  const pool = await getMysqlPool();
  const [workRoleChecks] = await pool.query<RowDataPacket[]>(
    "SELECT 1 FROM information_schema.table_constraints WHERE constraint_schema=DATABASE() AND table_name='users' AND constraint_name='users_single_identity'"
  );
  if (workRoleChecks.length === 0) {
    await pool.query("UPDATE users SET is_reviewer=0,is_designer=0 WHERE is_admin=1 AND (is_reviewer=1 OR is_designer=1)");
    await pool.query("UPDATE users SET is_reviewer=0 WHERE is_reviewer=1 AND is_designer=1");
    try {
      await pool.query("ALTER TABLE users ADD CONSTRAINT users_single_identity CHECK (is_admin + is_reviewer + is_designer <= 1)");
    } catch (error) {
      // Concurrent application starts can both reach the first migration.
      if ((error as {code?: string}).code !== "ER_CHECK_CONSTRAINT_DUP_NAME") throw error;
    }
  }
}

export async function initializeDatabase() {
  if (initialized) {
    return;
  }

  const db = await getDb();

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS users (
      id VARCHAR(36) PRIMARY KEY NOT NULL,
      username VARCHAR(50) NOT NULL,
      email VARCHAR(255) NULL,
      phone VARCHAR(11) NULL,
      password TEXT NOT NULL,
      avatar TEXT NULL,
      points INT NOT NULL DEFAULT 100,
      is_admin BOOLEAN NOT NULL DEFAULT FALSE,
      is_reviewer BOOLEAN NOT NULL DEFAULT FALSE,
      is_designer BOOLEAN NOT NULL DEFAULT FALSE,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NULL DEFAULT NULL,
      UNIQUE KEY users_email_unique (email),
      UNIQUE KEY users_phone_unique (phone),
      KEY users_phone_idx (phone),
      KEY users_email_idx (email)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS admin_point_adjustments (
      request_id VARCHAR(36) PRIMARY KEY,
      user_id VARCHAR(36) NOT NULL,
      actor_id VARCHAR(36) NOT NULL,
      reason VARCHAR(240) NOT NULL,
      before_points INT NOT NULL,
      after_points INT NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY admin_point_user_idx (user_id, created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await ensureColumn('users', 'is_reviewer', 'ALTER TABLE users ADD COLUMN is_reviewer BOOLEAN NOT NULL DEFAULT FALSE');
  await ensureColumn('users', 'is_designer', 'ALTER TABLE users ADD COLUMN is_designer BOOLEAN NOT NULL DEFAULT FALSE');
  await initializeAccountWorkRole();

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS transactions (
      id VARCHAR(36) PRIMARY KEY NOT NULL,
      user_id VARCHAR(36) NOT NULL,
      order_number VARCHAR(50) NOT NULL,
      tool_page VARCHAR(50) NOT NULL,
      description TEXT NOT NULL,
      points INT NOT NULL,
      actual_points INT NOT NULL DEFAULT 0,
      remaining_points INT NOT NULL,
      status VARCHAR(30) NOT NULL DEFAULT '成功',
      prompt TEXT NULL,
      request_params TEXT NULL,
      result_data TEXT NULL,
      psd_url VARCHAR(500) NULL,
      uploaded_image TEXT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY transactions_order_number_unique (order_number),
      KEY transactions_user_id_idx (user_id),
      KEY transactions_order_number_idx (order_number),
      KEY transactions_user_created_idx (user_id, created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS chat_messages (
      id VARCHAR(36) PRIMARY KEY NOT NULL,
      user_id VARCHAR(36) NOT NULL,
      type VARCHAR(20) NOT NULL,
      content TEXT NOT NULL,
      image_url TEXT NULL,
      uploaded_images JSON NULL,
      loading BOOLEAN NOT NULL DEFAULT FALSE,
      order_id VARCHAR(50) NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY chat_messages_user_id_idx (user_id),
      KEY chat_messages_created_at_idx (created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS captured_images (
      id VARCHAR(36) PRIMARY KEY NOT NULL,
      user_id VARCHAR(36) NOT NULL,
      image_url TEXT NOT NULL,
      original_url TEXT NULL,
      page_url TEXT NULL,
      page_title TEXT NULL,
      source_host VARCHAR(255) NULL,
      image_type VARCHAR(20) NOT NULL DEFAULT 'main',
      folder_id VARCHAR(36) NULL,
      is_favorite BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY captured_images_user_created_idx (user_id, created_at),
      KEY captured_images_user_folder_idx (user_id, folder_id),
      KEY captured_images_user_favorite_idx (user_id, is_favorite)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS material_folders (
      id VARCHAR(36) PRIMARY KEY NOT NULL,
      user_id VARCHAR(36) NOT NULL,
      name VARCHAR(80) NOT NULL,
      sort_order INT NOT NULL DEFAULT 0,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NULL DEFAULT NULL,
      UNIQUE KEY material_folders_user_name_unique (user_id, name),
      KEY material_folders_user_idx (user_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS recharge_codes (
      id VARCHAR(36) PRIMARY KEY NOT NULL,
      code VARCHAR(32) NOT NULL,
      amount_yuan INT NOT NULL,
      points INT NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'unused',
      created_by VARCHAR(36) NOT NULL,
      redeemed_by VARCHAR(36) NULL,
      transaction_id VARCHAR(36) NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      redeemed_at TIMESTAMP NULL DEFAULT NULL,
      UNIQUE KEY recharge_codes_code_unique (code),
      KEY recharge_codes_status_idx (status),
      KEY recharge_codes_created_at_idx (created_at),
      KEY recharge_codes_redeemed_by_idx (redeemed_by)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await ensureColumn('recharge_codes', 'currency', "ALTER TABLE recharge_codes ADD COLUMN currency VARCHAR(16) NOT NULL DEFAULT 'points'");
  await ensureColumn('users', 'ordinary_cents', 'ALTER TABLE users ADD COLUMN ordinary_cents BIGINT NOT NULL DEFAULT 0');
  await ensureColumn('users', 'vip_cents', 'ALTER TABLE users ADD COLUMN vip_cents BIGINT NOT NULL DEFAULT 0');
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS diamond_entries (
      user_id VARCHAR(36) NOT NULL,
      reference_id VARCHAR(64) NOT NULL,
      kind VARCHAR(24) NOT NULL,
      ordinary_delta BIGINT NOT NULL,
      vip_delta BIGINT NOT NULL,
      list_cents BIGINT NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, reference_id, kind),
      KEY diamond_history (user_id, created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS user_invite_codes (
      user_id VARCHAR(36) PRIMARY KEY,
      code CHAR(12) NOT NULL UNIQUE,
      enabled BOOLEAN NOT NULL DEFAULT TRUE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS user_referrals (
      invitee_id VARCHAR(36) PRIMARY KEY,
      inviter_id VARCHAR(36) NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY referrals_inviter (inviter_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS market_items (
      id VARCHAR(36) PRIMARY KEY NOT NULL,
      seller_id VARCHAR(36) NOT NULL,
      source_order_number VARCHAR(50) NULL,
      source_image_url TEXT NOT NULL,
      preview_image_url TEXT NOT NULL,
      thumbnail_url TEXT NULL,
      title VARCHAR(120) NOT NULL,
      description TEXT NULL,
      category VARCHAR(50) NOT NULL DEFAULT '手机壳图案',
      tags JSON NULL,
      price_points INT NOT NULL,
      platform_fee_rate DECIMAL(5, 2) NOT NULL DEFAULT 20.00,
      status VARCHAR(20) NOT NULL DEFAULT 'pending',
      license_type VARCHAR(30) NOT NULL DEFAULT 'standard',
      allow_commercial_use BOOLEAN NOT NULL DEFAULT TRUE,
      psd_url TEXT NULL,
      psd_file_name VARCHAR(255) NULL,
      psd_file_size INT NULL,
      psd_layer_count INT NOT NULL DEFAULT 0,
      psd_layers JSON NULL,
      rejection_reason TEXT NULL,
      approved_at TIMESTAMP NULL DEFAULT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NULL DEFAULT NULL,
      KEY market_items_status_created_idx (status, created_at),
      KEY market_items_seller_created_idx (seller_id, created_at),
      KEY market_items_source_order_idx (source_order_number)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await ensureColumn('market_items', 'dispatch_order_id', 'ALTER TABLE market_items ADD COLUMN dispatch_order_id VARCHAR(36) NULL');
  await ensureColumn('market_items', 'dispatch_delivery_version', 'ALTER TABLE market_items ADD COLUMN dispatch_delivery_version INT NULL');
  await ensureIndex('market_items', 'market_dispatch_delivery', 'CREATE UNIQUE INDEX market_dispatch_delivery ON market_items(dispatch_order_id, dispatch_delivery_version)');
  await ensureColumn('market_items', 'price_cents', 'ALTER TABLE market_items ADD COLUMN price_cents INT NULL');

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS market_purchases (
      id VARCHAR(36) PRIMARY KEY NOT NULL,
      item_id VARCHAR(36) NOT NULL,
      buyer_id VARCHAR(36) NOT NULL,
      seller_id VARCHAR(36) NOT NULL,
      order_number VARCHAR(50) NOT NULL,
      price_points INT NOT NULL,
      seller_points INT NOT NULL,
      platform_fee_points INT NOT NULL,
      buyer_remaining_points INT NOT NULL,
      seller_remaining_points INT NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY market_purchases_buyer_item_unique (buyer_id, item_id),
      UNIQUE KEY market_purchases_order_unique (order_number),
      KEY market_purchases_buyer_created_idx (buyer_id, created_at),
      KEY market_purchases_seller_created_idx (seller_id, created_at),
      KEY market_purchases_item_idx (item_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS support_tickets (
      id VARCHAR(36) PRIMARY KEY NOT NULL,
      user_id VARCHAR(36) NOT NULL,
      type VARCHAR(40) NOT NULL,
      title VARCHAR(120) NOT NULL,
      description TEXT NOT NULL,
      attachments JSON NULL,
      priority VARCHAR(20) NOT NULL DEFAULT 'normal',
      status VARCHAR(20) NOT NULL DEFAULT 'pending',
      related_order_number VARCHAR(80) NULL,
      page_url TEXT NULL,
      contact VARCHAR(120) NULL,
      admin_note TEXT NULL,
      handled_by VARCHAR(36) NULL,
      handled_at TIMESTAMP NULL DEFAULT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NULL DEFAULT NULL,
      KEY support_tickets_user_created_idx (user_id, created_at),
      KEY support_tickets_status_priority_idx (status, priority),
      KEY support_tickets_created_at_idx (created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await ensureColumn('support_tickets', 'attachments', 'ALTER TABLE support_tickets ADD COLUMN attachments JSON NULL');

  await db.execute(sql`CREATE TABLE IF NOT EXISTS support_reception (
    ticket_id VARCHAR(36) PRIMARY KEY, due DATETIME(3) NULL, state JSON NOT NULL,
    KEY support_reception_due (due)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS support_messages (
      sequence INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
      ticket_id VARCHAR(36) NOT NULL,
      client_id VARCHAR(36) NOT NULL,
      role VARCHAR(12) NOT NULL,
      body TEXT NOT NULL,
      attachments JSON NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY support_messages_request (ticket_id, client_id),
      KEY support_messages_history (ticket_id, sequence)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS dispatch_orders (
      id VARCHAR(36) PRIMARY KEY NOT NULL,
      order_number VARCHAR(50) NOT NULL,
      user_id VARCHAR(36) NOT NULL,
      worker_scope VARCHAR(24) NOT NULL DEFAULT 'normal',
      title VARCHAR(100) NOT NULL,
      source_image_url TEXT NOT NULL,
      source_image_urls JSON NULL,
      material VARCHAR(40) NOT NULL,
      material_template JSON NULL,
      requirements_revision VARCHAR(64) NOT NULL DEFAULT '0',
      finish_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
      custom_material VARCHAR(60) NULL,
      hollow BOOLEAN NOT NULL DEFAULT FALSE,
      hollow_details TEXT NULL,
      hollow_attachments JSON NULL,
      note TEXT NULL,
      note_attachments JSON NULL,
      delivery_hours INT NOT NULL,
      status VARCHAR(30) NOT NULL DEFAULT 'pending_assignment',
      designer_name VARCHAR(80) NULL,
      designer_user_id VARCHAR(36) NULL,
      after_sale_preference JSON NULL,
      comparison_image_url TEXT NULL,
      source_file_key VARCHAR(500) NULL,
      delivered_at TIMESTAMP NULL DEFAULT NULL,
      confirmed_at TIMESTAMP NULL DEFAULT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NULL DEFAULT NULL,
      UNIQUE KEY dispatch_orders_order_number_unique (order_number),
      KEY dispatch_orders_user_created_idx (user_id, created_at),
      KEY dispatch_orders_status_created_idx (status, created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await ensureColumn('dispatch_orders', 'allow_market_listing', 'ALTER TABLE dispatch_orders ADD COLUMN allow_market_listing BOOLEAN NULL');
  await ensureColumn('dispatch_orders', 'worker_scope', "ALTER TABLE dispatch_orders ADD COLUMN worker_scope VARCHAR(24) NOT NULL DEFAULT 'normal'");
  await ensureColumn('dispatch_orders', 'cancellation_history', 'ALTER TABLE dispatch_orders ADD COLUMN cancellation_history JSON NULL');
  await ensureColumn('dispatch_orders', 'material_template', 'ALTER TABLE dispatch_orders ADD COLUMN material_template JSON NULL');
  await ensureColumn('dispatch_orders', 'requirements_revision', "ALTER TABLE dispatch_orders ADD COLUMN requirements_revision VARCHAR(64) NOT NULL DEFAULT '0'");
  await ensureColumn('dispatch_orders', 'finish_confirmed', 'ALTER TABLE dispatch_orders ADD COLUMN finish_confirmed BOOLEAN NOT NULL DEFAULT FALSE');
  await ensureColumn('dispatch_orders', 'intervention_message_id', 'ALTER TABLE dispatch_orders ADD COLUMN intervention_message_id VARCHAR(36) NULL');
  await ensureColumn('dispatch_orders','service_state','ALTER TABLE dispatch_orders ADD COLUMN service_state JSON NULL');
  await ensureColumn('dispatch_orders','service_due','ALTER TABLE dispatch_orders ADD COLUMN service_due DATETIME(3) NULL');
  await ensureIndex('dispatch_orders','dispatch_service_due','CREATE INDEX dispatch_service_due ON dispatch_orders(service_due)');
  // With both consumers disabled no timer can retire a pending turn. Leave
  // it for staff without touching the separate stop or refund holds.
  if (!process.env.DISPATCH_RECEPTION_FROM && !process.env.DISPATCH_FIRST_REPAIR_FROM && process.env.SUPPORT_V2_ENABLED!=='1') {
    await db.execute(sql`UPDATE dispatch_orders SET service_due=NULL,
      service_state=JSON_SET(JSON_REMOVE(service_state,'$.pending'),'$.human',CAST('true' AS JSON),'$.revision',UUID())
      WHERE service_due IS NOT NULL`);
  }
  await ensureColumn('dispatch_orders', 'source_image_urls', 'ALTER TABLE dispatch_orders ADD COLUMN source_image_urls JSON NULL');
  await ensureColumn('dispatch_orders', 'designer_user_id', 'ALTER TABLE dispatch_orders ADD COLUMN designer_user_id VARCHAR(36) NULL');
  await ensureColumn('dispatch_orders', 'after_sale_preference', 'ALTER TABLE dispatch_orders ADD COLUMN after_sale_preference JSON NULL');

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS dispatch_artist_releases (
      id VARCHAR(36) PRIMARY KEY, order_id VARCHAR(36) NOT NULL, artist_id VARCHAR(96) NOT NULL,
      artist_name VARCHAR(100) NOT NULL, reason VARCHAR(300) NOT NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), KEY dispatch_release_order(order_id, created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS dispatch_delivery_versions (
      order_id VARCHAR(36) NOT NULL, version INT NOT NULL,
      designer_id VARCHAR(36) NULL, designer_name VARCHAR(80) NULL,
      comparison_image_url TEXT NULL, source_file_key VARCHAR(500) NULL,
      delivered_at DATETIME(3) NULL, client_id VARCHAR(64) NULL, fingerprint CHAR(64) NULL,
      buyer_messages INT NOT NULL,
      UNIQUE KEY dispatch_delivery_version_unique (order_id, version)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS dispatch_automation_settings (
      id INT PRIMARY KEY, enabled BOOLEAN NOT NULL DEFAULT TRUE, start_hour INT NOT NULL DEFAULT 0,
      end_hour INT NOT NULL DEFAULT 0, capacity INT NOT NULL DEFAULT 1,
      urgent_9h BOOLEAN NOT NULL DEFAULT FALSE, urgent_3h BOOLEAN NOT NULL DEFAULT FALSE,
      worker_poll_at DATETIME(3) NULL, trial_poll_at DATETIME(3) NULL,
      station_json JSON NULL, station_at DATETIME(3) NULL, station_issue VARCHAR(16) NULL, station_issue_at DATETIME(3) NULL,
      station_owner VARCHAR(8) NOT NULL DEFAULT 'legacy', station_paused_from VARCHAR(8) NULL,
      updated_by VARCHAR(36) NULL, updated_at DATETIME(3) NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await db.execute(sql`INSERT INTO dispatch_automation_settings (id) VALUES (1) ON DUPLICATE KEY UPDATE id=1`);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS dispatch_automation_jobs (
      id VARCHAR(36) PRIMARY KEY, order_id VARCHAR(36) NOT NULL, status VARCHAR(16) NOT NULL,
      single_review BOOLEAN NOT NULL DEFAULT FALSE,
      version INT NOT NULL, attempt INT NOT NULL, lease_round INT NOT NULL DEFAULT 1, lease VARCHAR(36) NULL, lease_expires_at DATETIME(3) NULL,
      revision_note TEXT NOT NULL, revision_attachments JSON NULL, error TEXT NULL,
      effect_key VARCHAR(500) NULL, psd_key VARCHAR(500) NULL, comparison_key VARCHAR(500) NULL,
      checks_json JSON NULL, updated_at DATETIME(3) NOT NULL,
      UNIQUE KEY dispatch_automation_order (order_id),
      KEY dispatch_automation_queue (status, lease_expires_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS dispatch_automation_review_messages (
      job_id VARCHAR(36) NOT NULL, review_version INT NOT NULL, reviewer_id VARCHAR(36) NOT NULL,
      note TEXT NOT NULL, attachments JSON NOT NULL, created_at DATETIME(3) NOT NULL,
      UNIQUE KEY dispatch_review_message_version (job_id, review_version)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS dispatch_automation_approvals (
      order_id VARCHAR(36) NOT NULL, review_version INT NOT NULL, delivery_version INT NOT NULL,
      reviewer_id VARCHAR(36) NOT NULL, approved_at DATETIME(3) NOT NULL,
      effect_key VARCHAR(500) NOT NULL,
      UNIQUE KEY dispatch_approved_review (order_id, review_version),
      UNIQUE KEY dispatch_approved_delivery (order_id, delivery_version)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await initializeReviewConversation();
  await initializeWorkerProgress();
  await initializeArtistUsage();
  await ensureColumn('dispatch_orders','reviewer_id','ALTER TABLE dispatch_orders ADD COLUMN reviewer_id VARCHAR(36) NULL');
  await ensureColumn('dispatch_orders','reviewer_claimed_at','ALTER TABLE dispatch_orders ADD COLUMN reviewer_claimed_at DATETIME(3) NULL');
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS dispatch_reviewer_history (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, order_id VARCHAR(36) NOT NULL,
      previous_reviewer_id VARCHAR(36), reviewer_id VARCHAR(36), actor_id VARCHAR(36) NOT NULL,
      action VARCHAR(12) NOT NULL, created_at DATETIME(3) NOT NULL, INDEX dispatch_reviewer_order(order_id,id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await initializeArtworkDraftArchive();
  await initializeArtworkFailureHistory();
  await initializeArtworkIssueColumns();
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS dispatch_revision_messages (
      id VARCHAR(36) PRIMARY KEY NOT NULL,
      order_id VARCHAR(36) NOT NULL,
      sender_id VARCHAR(36) NOT NULL,
      sender_role VARCHAR(16) NOT NULL,
      message_text TEXT NOT NULL,
      attachments JSON NOT NULL,
      client_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
      created_at DATETIME(3) NOT NULL,
      UNIQUE KEY dispatch_revision_client_unique (order_id, sender_id, client_id),
      KEY dispatch_revision_order_time_idx (order_id, created_at, id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await initializeDispatchTicketRecords();
  await ensureColumn('captured_images', 'folder_id', 'ALTER TABLE captured_images ADD COLUMN folder_id VARCHAR(36) NULL');
  await ensureColumn('captured_images', 'is_favorite', 'ALTER TABLE captured_images ADD COLUMN is_favorite BOOLEAN NOT NULL DEFAULT FALSE');
  await ensureIndex('captured_images', 'captured_images_user_folder_idx', 'CREATE INDEX captured_images_user_folder_idx ON captured_images (user_id, folder_id)');
  await ensureIndex('captured_images', 'captured_images_user_favorite_idx', 'CREATE INDEX captured_images_user_favorite_idx ON captured_images (user_id, is_favorite)');

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS notification_reads (
      user_id VARCHAR(36) NOT NULL, event_key CHAR(64) NOT NULL,
      PRIMARY KEY (user_id, event_key)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  initialized = true;
}
