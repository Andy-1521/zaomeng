import assert from "node:assert/strict";
import test from "node:test";
import { getNotificationPanelClassName } from "./notificationPanelClassName";

test("notification panel stays anchored inside the viewport on mobile", () => {
  const className = getNotificationPanelClassName();

  assert.match(className, /fixed right-2 top-\[52px\]/);
  assert.match(className, /w-\[min\(calc\(100vw-16px\),340px\)\]/);
  assert.match(className, /sm:absolute sm:right-0 sm:top-full/);
});
