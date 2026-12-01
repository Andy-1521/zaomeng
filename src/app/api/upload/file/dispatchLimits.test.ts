import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server";
import { createAuthCookieValue } from "@/lib/serverAuth";
import { POST } from "./route";

test("enforces the displayed source and attachment limits before storing dispatch images", async () => {
  const mb = 1024 * 1024;
  for (const [folder, size, error] of [
    ["uploads/dispatch-reference", 11 * mb, /图片文件无法读取/],
    ["uploads/dispatch-reference", 15 * mb + 1, /15MB/],
    ["uploads/dispatch-attachments", 8 * mb + 1, /8MB/],
    ["uploads", 10 * mb + 1, /10MB/],
  ] as const) {
    const body = new FormData();
    body.append("folder", folder);
    body.append("file", new Blob([new Uint8Array(size)], {type: "image/png"}), "sample.png");
    const request = new NextRequest("http://localhost/api/upload/file", { method: "POST", body });
    request.cookies.set("user", createAuthCookieValue({ id: "fixture" }));
    const response = await POST(request);
    assert.equal(response.status, 400);
    assert.match((await response.json()).message, error);
  }
});
