import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { TemplateLibrary } from '@/lib/dispatchTemplateLibrary';
import { getMysqlPool } from './client';

let ready: Promise<void> | undefined;
async function libraryDatabase() {
  const db = await getMysqlPool();
  ready ??= db.query(`CREATE TABLE IF NOT EXISTS dispatch_template_libraries (
    user_id VARCHAR(96) COLLATE utf8mb4_bin PRIMARY KEY, version INT UNSIGNED NOT NULL,
    items JSON NOT NULL, default_key VARCHAR(255) NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`).then(() => undefined).catch(error => {
    ready = undefined;
    throw error;
  });
  await ready;
  return db;
}

export async function readTemplateLibrary(user: string): Promise<TemplateLibrary> {
  const db = await libraryDatabase();
  const [rows] = await db.execute<RowDataPacket[]>(
    'SELECT version,items,default_key FROM dispatch_template_libraries WHERE user_id=?', [user]);
  const row = rows[0];
  return row ? {version:row.version, items:row.items, defaultKey:row.default_key} : {version:0, items:[], defaultKey:null};
}

// One version per account keeps simultaneous edits on different devices from overwriting each other.
export async function writeTemplateLibrary(user: string, {version, items, defaultKey}: TemplateLibrary) {
  const db = await libraryDatabase();
  const values = [JSON.stringify(items), defaultKey, user];
  if (!version) {
    try {
      await db.execute('INSERT INTO dispatch_template_libraries(items,default_key,user_id,version) VALUES(?,?,?,1)', values);
      return true;
    } catch (error) {
      if ((error as { code?: string }).code === 'ER_DUP_ENTRY') return false;
      throw error;
    }
  }
  const [result] = await db.execute<ResultSetHeader>(`UPDATE dispatch_template_libraries
    SET items=?,default_key=?,version=version+1 WHERE user_id=? AND version=?`, [...values, version]);
  return result.affectedRows === 1;
}
