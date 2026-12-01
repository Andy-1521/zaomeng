import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { inspectMarketPsdFromUrl, type MarketPsdLayerPreview } from './marketPsd';
import { renderMarketPreviewImage } from './marketPreviewImage';
import type { LocalPreviewMarketItem } from './localPreviewMarket';

type LocalLayers = { layers: MarketPsdLayerPreview[]; layerCount: number };
const running = new Map<string, Promise<LocalLayers>>();

function directory(item: LocalPreviewMarketItem) {
  const version = createHash('sha256').update(JSON.stringify(["clean-layer-v1", item.id, item.psdUrl, item.updatedAt])).digest('hex');
  return path.join(process.cwd(), '.cache', 'market-psd', version);
}

export async function localPsdLayers(item: LocalPreviewMarketItem): Promise<LocalLayers> {
  const folder = directory(item);
  const manifest = path.join(folder, 'layers.json');
  try {
    return JSON.parse(await readFile(manifest, 'utf8')) as LocalLayers;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const pending = running.get(folder);
  if (pending) return pending;
  const parse = (async () => {
    await mkdir(folder, { recursive: true });
    const result = await inspectMarketPsdFromUrl(String(item.psdUrl), {
      keyPrefix: 'local',
      async saveLayer(buffer, key) {
        const name = path.basename(key);
        const raster = await renderMarketPreviewImage(buffer, 'layer');
        await writeFile(path.join(folder, name), raster);
        return name;
      },
    });
    const temporary = path.join(folder, randomUUID() + '.json');
    await writeFile(temporary, JSON.stringify(result));
    await rename(temporary, manifest);
    return result;
  })().finally(() => running.delete(folder));
  running.set(folder, parse);
  return parse;
}

export async function localPsdLayerImage(item: LocalPreviewMarketItem, index: number) {
  const { layers } = await localPsdLayers(item);
  if (!layers[index]?.previewUrl) return null;
  return readFile(path.join(directory(item), `layer-${index + 1}.webp`));
}
