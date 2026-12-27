import assert from "node:assert/strict";
import test from "node:test";
import { deflateSync } from "node:zlib";
import { writePsdBuffer } from "ag-psd";
import sharp from "sharp";
import { readDispatchPsd, ReviewInputError } from "./dispatchReviewFiles";
import { renderMarketPreviewImage } from "./marketPreviewImage";
import { validateUploadedImageBuffer } from "./serverImageValidation";

const effect = (bytes: Buffer) => validateUploadedImageBuffer(bytes, {dispatchEffect:true});

test("dispatch effects must decode even when their dimensions and format can be read", async () => {
  for (const format of ["png", "jpeg", "webp"] as const) {
    const bytes = await sharp({create:{width:512,height:512,channels:3,background:"#2457ad"}})[format]().toBuffer();
    assert.equal((await effect(bytes)).format, format);
    const broken = bytes.subarray(0, Math.floor(bytes.length / 2));
    if (format !== "webp") assert.equal((await sharp(broken).metadata()).format, format);
    await assert.rejects(effect(broken), /图片文件无法读取/);
  }
});

test("dispatch effects and buyer previews reject the same oversized image before decoding", async () => {
  const bytes = await sharp({create:{width:64,height:64,channels:3,background:"#2457ad"}}).jpeg().toBuffer();
  // Change only the dimensions in the JPEG frame header rather than allocating 67M pixels.
  const frame = bytes.indexOf(Buffer.from([0xff, 0xc0]));
  assert.ok(frame > 0);
  bytes.writeUInt16BE(8192, frame + 5);
  bytes.writeUInt16BE(8193, frame + 7);
  await assert.rejects(effect(bytes), /像素过大/);
  await assert.rejects(renderMarketPreviewImage(bytes, "image", "dispatch"), /pixel limit/i);
});

test("dispatch PSD validation checks declared blocks and composite lengths without requiring a compatibility preview", async () => {
  const psd = writePsdBuffer({width:32,height:32,children:[{name:"图案"}]});
  const read = (bytes: Buffer) => readDispatchPsd(new File([new Uint8Array(bytes)], "稿件.psd"));
  assert.deepEqual(await read(psd),psd);
  await assert.rejects(read(psd.subarray(0,26)), ReviewInputError);
  let offset = 26;
  for (let block = 0; block < 3; block++) {
    const broken = Buffer.from(psd);
    broken.writeUInt32BE(psd.length, offset);
    await assert.rejects(read(broken), /不完整/);
    offset += 4 + psd.readUInt32BE(offset);
  }
  assert.deepEqual(await read(psd.subarray(0,offset)), psd.subarray(0,offset));
  await assert.rejects(read(psd.subarray(0,-1)), /不完整/);
  const raw = Buffer.concat([psd.subarray(0,offset),Buffer.alloc(2 + 32 * 32 * 3)]);
  assert.deepEqual(await read(raw), raw);
  await assert.rejects(read(raw.subarray(0,-1)), /不完整/);
  const missingAlpha = Buffer.from(raw);
  missingAlpha.writeUInt16BE(4, 12);
  await assert.rejects(read(missingAlpha), /不完整/);
  const complete = Buffer.concat([missingAlpha, Buffer.alloc(32 * 32)]);
  assert.deepEqual(await read(complete), complete);
});

function layeredSample() {
  const psd = writePsdBuffer({width:32,height:32,children:[{name:"图案"}]});
  const read = (bytes: Buffer) => readDispatchPsd(new File([new Uint8Array(bytes)], "分层稿.psd"));
  let offset = 26;
  for (let i = 0; i < 3; i++) offset += 4 + psd.readUInt32BE(offset);
  return { psd, offset, read };
}

test("dispatch checks each RLE row, even if the composite has enough bytes overall", async () => {
  const { psd, offset, read } = layeredSample();
  assert.equal(psd.readUInt16BE(offset), 1);
  const rows = psd.readUInt16BE(12) * 32;
  const empty = Buffer.from(psd);
  empty.fill(0, offset + 2, offset + 2 + rows * 2);
  await assert.rejects(read(empty), /不完整/);
  const damaged = Buffer.from(psd);
  damaged[offset + 2 + rows * 2] = 127;
  await assert.rejects(read(damaged), /不完整/);
});

test("dispatch checks ZIP composites with and without prediction, including short and truncated streams", async () => {
  const { psd, offset, read } = layeredSample();
  for (const method of [2, 3]) {
    const header = Buffer.concat([psd.subarray(0, offset), Buffer.from([0, method])]);
    const zip = (length: number) => Buffer.concat([header, deflateSync(Buffer.alloc(length))]);
    const expected = 32 * 32 * psd.readUInt16BE(12);
    const complete = zip(expected);
    assert.deepEqual(await read(complete), complete);
    await assert.rejects(read(complete.subarray(0, -1)), /不完整/);
    await assert.rejects(read(zip(expected - 1)), /不完整/);
    await assert.rejects(read(zip(expected + 1)), /不完整/);
    await assert.rejects(read(Buffer.concat([header, Buffer.from([0])])), /不完整/);
    header.writeUInt32BE(512, 14);
    header.writeUInt32BE(512, 18);
    header.writeUInt16BE(16, 22);
    const multiChunk = zip(512 * 512 * psd.readUInt16BE(12) * 2);
    assert.deepEqual(await read(multiChunk), multiChunk);
    header.writeUInt32BE(10000, 14);
    header.writeUInt32BE(10000, 18);
    await assert.rejects(read(zip(1)), /超过 512 MB/);
  }
});
