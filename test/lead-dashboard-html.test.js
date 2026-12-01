import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const dashboardHtml = readFileSync(new URL("../lead-dashboard.html", import.meta.url), "utf8");

test("dashboard exposes a no-email first-sketch test backed by Claude", () => {
  assert.match(dashboardHtml, /Claude Haiku \+ Sonnet/);
  assert.match(dashboardHtml, /id="runSketchTest"/);
  assert.match(dashboardHtml, /id="runRawSketchTest"/);
  assert.match(dashboardHtml, /first_sketch_raw_test/);
  assert.match(dashboardHtml, /action:'first_sketch_test'/);
  assert.match(dashboardHtml, /GENERATE_FIRST_SKETCH_TEST/);
  assert.match(dashboardHtml, /מייל: לא נשלח/);
  assert.match(dashboardHtml, /runtimeRevision/);
  assert.match(dashboardHtml, /if\(!value\)return''/);
  assert.match(dashboardHtml, /error\.data\?\.details/);
});

test("dashboard can mark the unsent backlog and connect multiple reply mailboxes", () => {
  assert.match(dashboardHtml, /id="markBacklog"/);
  assert.match(dashboardHtml, /action:'backlog_mark'/);
  assert.match(dashboardHtml, /id="replyMailboxList"/);
  assert.match(dashboardHtml, /action=reply_mailboxes/);
  assert.match(dashboardHtml, /action:'save_reply_mailboxes'/);
  assert.match(dashboardHtml, /reply-mailbox:checked/);
  assert.match(dashboardHtml, /id="runPositiveReplyTest"/);
  assert.match(dashboardHtml, /action:'simulate_positive_reply_test'/);
  assert.match(dashboardHtml, /SIMULATE_POSITIVE_REPLY_TEST/);
  assert.match(dashboardHtml, /id="runColdOutreachTest"/);
  assert.match(dashboardHtml, /action:'cold_outreach_test'/);
  assert.match(dashboardHtml, /RUN_PAUSED_COLD_OUTREACH_TEST/);
});

test("dashboard inline JavaScript remains syntactically valid", () => {
  const scripts = [...dashboardHtml.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
  assert.equal(scripts.length, 1);
  assert.doesNotThrow(() => new vm.Script(scripts[0][1]));
});
