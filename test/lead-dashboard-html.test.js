import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const dashboardHtml = readFileSync(new URL("../lead-dashboard.html", import.meta.url), "utf8");

test("dashboard exposes a no-email first-sketch test backed by Claude", () => {
  assert.match(dashboardHtml, /Claude Haiku \+ Sonnet/);
  assert.match(dashboardHtml, /id="runSketchTest"/);
  assert.match(dashboardHtml, /action:'first_sketch_test'/);
  assert.match(dashboardHtml, /GENERATE_FIRST_SKETCH_TEST/);
  assert.match(dashboardHtml, /מייל: לא נשלח/);
  assert.match(dashboardHtml, /error\.data\?\.details/);
});

test("dashboard inline JavaScript remains syntactically valid", () => {
  const scripts = [...dashboardHtml.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
  assert.equal(scripts.length, 1);
  assert.doesNotThrow(() => new vm.Script(scripts[0][1]));
});
