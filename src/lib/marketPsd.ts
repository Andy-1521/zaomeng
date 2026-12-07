import { initializeCanvas } from 'market-ag-psd';
import sharp from 'sharp';

initializeCanvas(
  ((width: number, height: number) => ({
    width,
    height,
    getContext: () => ({
      createImageData: (imageWidth: number, imageHeight: number) => ({
        width: imageWidth,
        height: imageHeight,
        data: new Uint8ClampedArray(imageWidth * imageHeight * 4),
      }),
    }),
  })) as never,
  ((width: number, height: number) => ({
    width,
    height,
    data: new Uint8ClampedArray(width * height * 4),
  })) as never
);

export const MAX_PSD_PARSE_BYTES = 120 * 1024 * 1024;


export function renderPsdPixels(data: Uint8ClampedArray | Uint8Array | Uint16Array | Float32Array, width: number, height: number, edge: number | null) {
  const channelCount = Math.round(data.length / (width * height));
  const channels = channelCount === 1 || channelCount === 2 || channelCount === 3 || channelCount === 4 ? channelCount : 4;

  // Photoshop stores all four channels at the document depth, including alpha.
  const pixels = data instanceof Uint16Array ? Uint8Array.from(data, value => Math.round(value / 257))
    : data instanceof Float32Array ? Uint8ClampedArray.from(data, value => value * 255) : data;
  const image = sharp(Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength), {
    raw: {
      width,
      height,
      channels,
    },
  })
    .ensureAlpha();
  if (edge === null) return image.png().toBuffer();
  return image.resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 78 })
    .toBuffer();
}
