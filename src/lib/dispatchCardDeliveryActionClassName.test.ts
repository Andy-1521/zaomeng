import assert from "node:assert/strict";
import test from "node:test";
import {
  getDispatchCardDeliveryActionClassName,
  getDispatchCardHallClaimActionClassName,
  getDispatchCardContentClassName,
  getDispatchOrderListClassName,
} from "./dispatchCardDeliveryActionClassName";

test("anchors delivery in the lower-right without taking up card flow space", () => {
  const className = getDispatchCardDeliveryActionClassName();
  assert.match(className, /absolute/);
  assert.match(className, /bottom-3/);
  assert.match(className, /right-3/);
});

test("anchors hall claim in the lower-right without taking up card flow space", () => {
  const className = getDispatchCardHallClaimActionClassName();
  assert.match(className, /absolute/);
  assert.match(className, /bottom-3/);
  assert.match(className, /right-3/);
});

test("keeps dispatch order lists centered at a focused readable width", () => {
  const className = getDispatchOrderListClassName();
  assert.match(className, /mx-auto/);
  assert.match(className, /max-w-4xl/);
});

test("vertically centers the order image alongside card details", () => {
  const className = getDispatchCardContentClassName();
  assert.match(className, /items-center/);
});
