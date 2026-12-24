import dotenv from 'dotenv';
import type { RowDataPacket } from 'mysql2/promise';
import { initializeDatabase } from '@/storage/database/init-db';
import { getMysqlPool } from '@/storage/database/client';

dotenv.config({ path: '.env.local' });

async function main() {
  await initializeDatabase();
  const pool = await getMysqlPool();
  const [psdColumn] = await pool.query<RowDataPacket[]>(
    "SHOW COLUMNS FROM dispatch_automation_drafts WHERE Field='psd_key'",
  );
  if (psdColumn[0]?.Null !== 'YES') {
    throw new Error('dispatch_automation_drafts.psd_key 缺失或不允许为空，停止发布');
  }
  const [protocolColumns] = await pool.query<RowDataPacket[]>(
    "SHOW COLUMNS FROM dispatch_automation_jobs WHERE Field='single_review'",
  );
  const protocol = protocolColumns[0];
  if (protocol?.Type !== 'tinyint(1)' || protocol.Null !== 'NO' || String(protocol.Default) !== '0') {
    throw new Error('dispatch_automation_jobs.single_review 不是 BOOLEAN NOT NULL DEFAULT FALSE，停止发布');
  }
  const [rows] = await pool.query(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name IN (?, ?) ORDER BY table_name",
    ['market_items', 'market_purchases'],
  );
  console.log(JSON.stringify({ ok: true, checkedTables: rows }, null, 2));
  await pool.end();
}

main().catch(async (error) => {
  console.error(error);
  await getMysqlPool().then((pool) => pool.end()).catch(() => {});
  process.exitCode = 1;
});
