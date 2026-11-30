import assert from "node:assert/strict";
import test from "node:test";
import { getProfileSectionFromLegacyTab, getProfileSectionHref } from "./profileSectionHref";

test("maps profile sections to independent routes", () => {
  assert.equal(getProfileSectionHref("info"), "/profile");
  assert.equal(getProfileSectionHref("security"), "/profile/security");
  assert.equal(getProfileSectionHref("transactions"), "/profile/transactions");
  assert.equal(getProfileSectionHref("recharge"), "/profile/recharge");
});

test("preserves supported legacy profile tab links", () => {
  assert.equal(getProfileSectionFromLegacyTab("security"), "security");
  assert.equal(getProfileSectionFromLegacyTab("transactions"), "transactions");
  assert.equal(getProfileSectionFromLegacyTab("unknown"), null);
});
