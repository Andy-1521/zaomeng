import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import dotenv from 'dotenv';
import { marketFeatureDirectory } from '../../src/lib/marketFeatureDirectory';
import { getMysqlPool } from '../../src/storage/database/client';
import { marketManager } from '../../src/storage/database/marketManager';

// Run separately from deployment so old listings cannot delay a release.
export async function warmMarketFeatures() {
  const { marketFeatureKey, readMarketFeature, backfillMarketTone } = await import('../../src/lib/marketSearchFeatures');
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
        if (feature && (await stat(join(marketFeatureDirectory(), marketFeatureKey(row)))).isFile()) {
          if (cold || await backfillMarketTone(row, feature)) totals.generated++;
          else totals.reused++;
          continue;
        }
      } catch { /* Continue with other approved listings. */ }
      totals.failed++;
      console.warn('[图市] 搜图特征未保存', row.id);
    }
    if (rows.length < pageSize) return totals;
  }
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
