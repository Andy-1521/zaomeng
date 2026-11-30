import assert from "node:assert/strict";
import test from "node:test";
import { buildAttachmentContentDisposition } from "./contentDisposition";

test("keeps non-ASCII attachment names in UTF-8 while emitting an ASCII fallback", () => {
  const value = buildAttachmentContentDisposition("海浪蓝鲸-需求主图.png");

  assert.equal(value, "attachment; filename=\"____-____.png\"; filename*=UTF-8''%E6%B5%B7%E6%B5%AA%E8%93%9D%E9%B2%B8-%E9%9C%80%E6%B1%82%E4%B8%BB%E5%9B%BE.png");
  assert.ok([...value].every((character) => character.codePointAt(0)! <= 0x7f));
  assert.equal(new Headers({ "Content-Disposition": value }).get("Content-Disposition"), value);
});

test("removes quotes and line breaks from the legacy filename fallback", () => {
  const value = buildAttachmentContentDisposition('test"\r\nname.png');

  assert.equal(value, "attachment; filename=\"test___name.png\"; filename*=UTF-8''test%22%0D%0Aname.png");
});
