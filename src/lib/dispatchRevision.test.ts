import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server";
import { normalizeFolder } from "./localUploadStorage";
import { createAuthCookieValue } from "./serverAuth";
import { POST as uploadFile } from "@/app/api/upload/file/route";
import {
  MAX_DISPATCH_REVISION_ATTACHMENT_SIZE,
  normalizeDispatchRevisionSubmission,
} from "./dispatchRevision";

const userId = "buyer-1";
const hostname = "demo.oss-cn-hongkong.aliyuncs.com";
const base = `https://${hostname}/${normalizeFolder("uploads/support-feedback")}/${userId}`;
const attachment = { name: "剪贴板", url: `${base}/123_45.png?Expires=123`, size: 1024 };

function submit(body: unknown) {
  return normalizeDispatchRevisionSubmission(body, userId, url => new URL(url).hostname === hostname);
}

test("preserves short descriptions, extensionless display names and up to three uploaded images", () => {
  assert.deepEqual(submit({ description: " 改 " }), { description: "改", attachments: [] });
  const attachments = [attachment, { ...attachment, size: MAX_DISPATCH_REVISION_ATTACHMENT_SIZE }, attachment];
  assert.deepEqual(submit({ description: "改", attachments }).attachments, attachments);
});

test("requires non-empty text and validates attachment count and size", () => {
  assert.throws(() => submit({ description: "  " }), /请填写修改内容/);
  assert.throws(() => submit({ description: "改", attachments: Array(4).fill(attachment) }), /最多上传 3 个附件/);
  assert.throws(() => submit({ description: "改", attachments: [{ ...attachment, size: MAX_DISPATCH_REVISION_ATTACHMENT_SIZE + 1 }] }), /8MB/);
});

test("only accepts HTTPS image keys uploaded for the ticket owner in the configured bucket", () => {
  for (const url of [
    `${base}/123_45.pdf`,
    attachment.url.replace("https:", "http:"),
    attachment.url.replace(hostname, "another.oss-cn-hongkong.aliyuncs.com"),
    attachment.url.replace("/buyer-1/", "/buyer-2/"),
    attachment.url.replace("uploads/support-feedback", "uploads"),
    attachment.url.replace("/123_45.png", "/nested/123_45.png"),
  ]) {
    assert.throws(() => submit({ description: "改", attachments: [{ ...attachment, name: "screen.png", url }] }), /附件地址/);
  }
});

test("support image uploads reject oversized files before reading the buffer", async () => {
  const file = new File([], "screen.png", { type: "image/png" });
  let bufferRead = false;
  Object.defineProperty(file, "size", { value: MAX_DISPATCH_REVISION_ATTACHMENT_SIZE + 1 });
  file.arrayBuffer = async () => { bufferRead = true; return new ArrayBuffer(0); };
  const data = new FormData();
  data.append("file", file);
  data.append("folder", "uploads/support-feedback");
  const request = new NextRequest("https://example.test/api/upload/file");
  request.cookies.set("user", createAuthCookieValue({ id: userId }));
  request.formData = async () => data;
  const response = await uploadFile(request);
  assert.equal(response.status, 400);
  assert.match((await response.json()).message, /8MB/);
  assert.equal(bufferRead, false);
});

test("revision PSD attachments can accompany images and must belong to their sender", () => {
  const url = 'https://' + hostname + '/uploads/dispatch-revision-psd/' + userId + '/c9d8f920-29cf-4e3c-92ab-da40452f3de2.psd';
  const psd = { name: '返修.PSD', size: 90 * 1024 * 1024, url };
  assert.deepEqual(submit({ attachments: [attachment, psd] }).attachments, [attachment, psd]);
  assert.throws(() => submit({ attachments: [{ ...psd, url: url.replace(userId, 'other') }] }), /附件地址/);
  assert.throws(() => submit({ attachments: [{ ...psd, size: 120 * 1024 * 1024 + 1 }] }), /120MB/);
});

test("revision PSD upload rejects a renamed non-PSD before object storage", async () => {
  const data = new FormData();
  data.set('folder', 'uploads/dispatch-revision-psd');
  data.set('file', new File(['not a PSD'], 'source.psd'));
  const request = new NextRequest("https://example.test/api/upload/file", { method: 'POST', body: data });
  request.cookies.set('user', createAuthCookieValue({ id: userId }));
  const response = await uploadFile(request);
  assert.equal(response.status, 400);
  assert.match((await response.json()).message, /PSD/);
});
