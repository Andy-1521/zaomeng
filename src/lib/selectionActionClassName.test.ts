import assert from "node:assert/strict";
import test from "node:test";
import { getSelectionActionClassName } from "./selectionActionClassName";

test("uses the same hover and focus treatment for selection actions", () => {
  const className = getSelectionActionClassName();
  assert.match(className, /hover:border-purple-300\/25/);
  assert.match(className, /focus-visible:ring-purple-300\/45/);
});

test("uses one accent treatment for active selection actions", () => {
  const className = getSelectionActionClassName({ active: true });
  assert.match(className, /border-purple-300\/35/);
  assert.match(className, /bg-purple-500\/\[0\.18\]/);
  assert.match(className, /ring-purple-300\/25/);
});

test("disables selection actions without retaining hover emphasis", () => {
  const className = getSelectionActionClassName({ disabled: true, active: true });
  assert.match(className, /cursor-not-allowed/);
  assert.match(className, /disabled:opacity-40/);
  assert.doesNotMatch(className, /hover:border-purple-300\/25/);
  assert.doesNotMatch(className, /ring-purple-300\/25/);
});
