import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { renderMarketPreviewImage } from '../src/lib/marketPreviewImage';

async function main() {
  const sources = path.resolve('assets/market-hero');
  const target = path.resolve('public/assets/market-hero/thumbs');
  const tiles: Buffer[] = [];
  for (let index = 1; index <= 18; index++) {
    const filename = `dev-market-${String(index).padStart(2, '0')}.webp`;
    const source = await sharp(path.join(sources, filename)).resize(202, 360, { fit: 'cover' }).png().toBuffer();
    const thumbnail = await renderMarketPreviewImage(source, 'image', 'market');
    await writeFile(path.join(target, filename), thumbnail);
    tiles.push(thumbnail);
  }

  // Assemble the already-watermarked tiles in the same nine columns as the hero.
  for (const [width, height, filename] of [[198, 352, 'market-hero.webp'], [108, 192, 'market-hero-small.webp']] as const) {
    const layers = await Promise.all(tiles.map(async (tile, index) => ({
      input: await sharp(tile).resize(width, height, { fit: 'cover' }).png().toBuffer(),
      left: (index % 9) * width,
      top: Math.floor(index / 9) * height,
    })));
    await sharp({ create: { width: width * 9, height: height * 2, channels: 3, background: '#1d2130' } })
      .composite(layers).webp({ quality: 80, effort: 6 }).toFile(path.resolve('src/app/market', filename));
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
