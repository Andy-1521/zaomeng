import assert from "node:assert/strict";
import test from "node:test";
import { estimateServerClockOffset, formatDispatchWaitTime, getDispatchStatusLabel, toggleDispatchCard } from "./dispatchCardState";

test("opens a dispatch card when another card is selected", () => {
  assert.equal(toggleDispatchCard(null, "order-1"), "order-1");
  assert.equal(toggleDispatchCard("order-1", "order-2"), "order-2");
});

test("closes the selected dispatch card when toggled again", () => {
  assert.equal(toggleDispatchCard("order-1", "order-1"), null);
});

test("shows elapsed waiting time with minute precision", () => {
  const now = Date.parse("2026-11-27T12:00:00.000Z");
  assert.equal(formatDispatchWaitTime("2026-11-27T11:59:40.000Z", now), "刚刚发布");
  assert.equal(formatDispatchWaitTime("2026-11-27 11:42:00", now), "已等18分");
  assert.equal(formatDispatchWaitTime("2026-11-27T11:42:00.000Z", now), "已等18分");
  assert.equal(formatDispatchWaitTime("2026-11-27T11:00:00.000Z", now), "已等1小时");
  assert.equal(formatDispatchWaitTime("2026-11-27T10:36:00.000Z", now), "已等1小时24分");
  assert.equal(formatDispatchWaitTime("2026-11-26T10:58:00.000Z", now), "已等1天1小时2分");
});

test("estimates server clock offset using request midpoint to reduce latency bias", () => {
  const requestStartedAt = Date.parse("2026-11-27T12:00:00.000Z");
  const responseReceivedAt = requestStartedAt + 800;
  assert.equal(estimateServerClockOffset("2026-11-27T12:00:05.000Z", requestStartedAt, responseReceivedAt), 4600);
  assert.equal(estimateServerClockOffset("invalid", requestStartedAt, responseReceivedAt), 0);
});

test("uses marketplace language for dispatch statuses", () => {
  assert.equal(getDispatchStatusLabel("pending_assignment"), "待接单");
  assert.equal(getDispatchStatusLabel("in_progress"), "处理中");
  assert.equal(getDispatchStatusLabel("delivered"), "待确认");
  assert.equal(getDispatchStatusLabel("completed"), "已完成");
});
