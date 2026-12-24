import path from 'node:path';

// Change this version when the model or stored descriptors become incompatible.
export const marketFeatureCacheName = 'market-image-features-v1';
export const marketGlobalIndexName = 'globals-v1.bin';

export function marketFeatureDirectory() {
  return process.env.MARKET_FEATURE_DIR || path.join(process.cwd(), '.cache', marketFeatureCacheName);
}
