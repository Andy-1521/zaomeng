import { link, lstat, mkdir, opendir } from 'node:fs/promises';
import { join } from 'node:path';
import dotenv from 'dotenv';
import { marketFeatureCacheName, marketGlobalIndexName } from '../../src/lib/marketFeatureDirectory';

async function cacheDirectory(root: string, create: boolean) {
  let directory = root;
  for (const name of ['.cache', marketFeatureCacheName]) {
    directory = join(directory, name);
    if (create) await mkdir(directory, { recursive: true });
    // Do not follow a cache directory redirected outside the release.
    if (!(await lstat(directory).catch(() => null))?.isDirectory()) return null;
  }
  return directory;
}

export async function reuseMarketFeatures(live: string, release: string) {
  const source = await cacheDirectory(live, false);
  if (!source) return 0;
  const target = await cacheDirectory(release, true);
  if (!target) return 0;
  let count = 0;
  // Feature writers replace via atomic rename. Each release keeps its own directory
  // while immutable entries share disk blocks with the rollback copy.
  for await (const entry of await opendir(source)) {
    if (!entry.isFile() || (entry.name !== marketGlobalIndexName && !/^[a-f0-9]{64}$/.test(entry.name))) continue;
    try {
      await link(join(source, entry.name), join(target, entry.name));
      if (entry.name !== marketGlobalIndexName) count++;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST' && code !== 'ENOENT') throw error;
    }
  }
  return count;
}

if (require.main === module) {
  dotenv.config({ path: '.env.local', quiet: true });
  if (process.env.MARKET_FEATURE_DIR) {
    console.log('[deploy] leaving custom MARKET_FEATURE_DIR unchanged');
  } else {
    reuseMarketFeatures(process.argv[2], process.cwd())
      .then(count => console.log(`[deploy] reused ${count} market search features`))
      .catch(() => console.warn('[deploy] feature reuse incomplete, search will rebuild missing entries'));
  }
}
