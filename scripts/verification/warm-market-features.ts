import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import dotenv from 'dotenv';
import { marketFeatureDirectory } from '../../src/lib/marketFeatureDirectory';
import { getMysqlPool } from '../../src/storage/database/client';
import { marketManager } from '../../src/storage/database/marketManager';

// Run separately from deployment so old listings cannot delay a release.
export async function warmMarketFeatures() {
  const { marketFeatureKey, readMarketFeature, backfillMarketTone, buildMarketGlobalIndex, MAX_GLOBALS } = await import('../../src/lib/marketSearchFeatures');
  const keys = new Set<string>();
  const totals = { scanned: 0, reused: 0, generated: 0, failed: 0 };
  let cursor = '';
  const pageSize = 64;
  for (;;) {
    const rows = await marketManager.imageSearchCandidates('', cursor, pageSize, null);
    for (const row of rows) {
      cursor = row.id;
      totals.scanned++;
      try {
        const { feature, cold } = await readMarketFeature(row, false);
        // The web server can use a memory-only result. A one-off process cannot.
        const key = marketFeatureKey(row);
        if (feature && (await stat(join(marketFeatureDirectory(), key))).isFile()) {
          if (cold || await backfillMarketTone(row, feature)) totals.generated++;
          else totals.reused++;
          if (keys.size < MAX_GLOBALS) keys.add(key);
          continue;
        }
      } catch { /* Continue with other approved listings. */ }
      totals.failed++;
      console.warn('[图市] 搜图特征未保存', row.id);
    }
    if (rows.length < pageSize) break;
  }
  if (!totals.failed && keys.size && await buildMarketGlobalIndex(keys) !== keys.size) throw new Error('图市检索索引生成不完整');
  return totals;
}

if (require.main === module) {
  dotenv.config({ path: '.env.local', quiet: true });
  warmMarketFeatures().then(totals => {
    console.log(JSON.stringify(totals));
    if (totals.failed) process.exitCode = 1;
  }).catch(() => {
    console.error('[图市] 搜图特征预计算中断');
    process.exitCode = 1;
  }).finally(() => getMysqlPool().then(pool => pool.end()).catch(() => {}));
}
