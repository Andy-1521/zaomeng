import assert from "node:assert/strict";
import test from "node:test";
import { getDispatchDesignerName } from "./dispatchDesignerAccount";

test("moves a trailing account suffix into a separate account badge", () => {
  assert.equal(getDispatchDesignerName("Codex画师模拟账号"), "Codex画师模拟");
});

test("preserves designer names that do not end with the account suffix", () => {
  assert.equal(getDispatchDesignerName("造梦画师"), "造梦画师");
});
