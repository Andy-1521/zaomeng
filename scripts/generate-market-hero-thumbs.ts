import { readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { renderMarketPreviewImage } from '../src/lib/marketPreviewImage';

async function main() {
  const sources = path.resolve('assets/market-hero');
  const target = path.resolve('public/assets/market-hero/thumbs');
  for (const filename of await readdir(sources)) {
    if (!/^dev-market-\d{2}\.webp$/.test(filename)) continue;
    const source = await sharp(path.join(sources, filename)).resize(202, 360, { fit: 'cover' }).png().toBuffer();
    const thumbnail = await renderMarketPreviewImage(source, 'image', 'market');
    await writeFile(path.join(target, filename), thumbnail);
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
