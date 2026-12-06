import assert from "node:assert/strict";
import test from "node:test";
import { deliverRevisedSketch, generateRevisedSketch } from "../server/first-sketch.js";
import { processRevisionQueue, revisionAttachment, revisionToken, validRevisionToken } from "../server/sketch-revision.js";

const recordId = "recABCDEFGHIJKLMN";
const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jJaQAAAAASUVORK5CYII=";
const document = '<!DOCTYPE html><html lang="en"><head><title>Acme</title></head><body><main><h1>Acme</h1><section id="contact">Contact</section></main></body></html>';

test("revision links are bound to one record and only supported image bytes are accepted", () => {
  const token = revisionToken(recordId, "test-secret");
  assert.equal(validRevisionToken(recordId, token, "test-secret"), true);
  assert.equal(validRevisionToken("rec0123456789abcd", token, "test-secret"), false);
  assert.equal(revisionAttachment(png), png);
  assert.throws(() => revisionAttachment("data:image/png;base64,SGVsbG8="));
});

test("queued revision places the upload, publishes fixed controls and replies in the original thread", async () => {
  const job = { record_id: recordId, notes: "Please replace our logo.", attachment: png };
  const queries = [];
  const calls = {};
  const revised = document.replace("<h1>", '<header class="brand"><img src="SITESNAP_CUSTOMER_IMAGE" alt="Acme logo"><a href="tel:+15035550178">503-555-0178</a></header><h1>');
  const dependencies = {
    config: { airtable: { rawOutscraperTableId: "raw" }, firstSketch: { fields: { auditedOutput: "Original HTML" } },
      vercelDelivery: { projectName: "preview" } },
    airtable: {
      getRecord: async () => ({ fields: { "Original HTML": document, "Business Name": "Acme", "Business ID": recordId,
        "Delivery Channel": "instantly_reply", "Instantly Sketch Reply ID": "original-thread", "Reply Mailbox": "business@example.test" } }),
      getRecordFromTable: async () => ({ fields: { City: "Portland", State: "OR", Phone: "503-555-0142" } })
    },
    sketchHtml: { generate: async request => { calls.request = request; return revised; } },
    sketchAudit: { generate: async () => revised },
    vercelDelivery: {
      deployHtml: async html => { calls.html = html; return { id: "deployment", url: "preview.example.test" }; },
      waitUntilReady: async id => { calls.ready = id; }
    },
    instantly: { replyToEmail: async mail => { calls.mail = mail; } }
  };
  const sql = async (parts, ...values) => {
    queries.push({ query: parts.join("?"), values });
    return queries.length === 1 ? [job] : [];
  };
  const result = await processRevisionQueue(sql, {
    generate: item => generateRevisedSketch(item, dependencies),
    deliver: sketch => deliverRevisedSketch(sketch, dependencies)
  });
  assert.deepEqual(result, { processed: 1, status: "sent" });
  assert.match(calls.request.user, /replace our logo/);
  assert.equal(calls.request.user.includes(png), false);
  assert.equal(calls.html.includes(png), true);
  assert.match(calls.html, /personal-support\?record_id=recABCDEFGHIJKLMN&amp;business_name=Acme/);
  assert.match(calls.html, /searchParams\.set\("preview_url",preview\.href\)/);
  assert.doesNotMatch(calls.html, /office@sitesnappreview\.com/);
  assert.match(calls.html, /<header class="brand sitesnap-brand-header">/);
  assert.match(calls.html, /id="sitesnap-location"/);
  assert.match(calls.html, /href="tel:\+15035550178"/);
  assert.doesNotMatch(calls.html, /tel:5035550142/);
  assert.match(calls.html, /checkout\?record_id=recABCDEFGHIJKLMN/);
  assert.equal(calls.ready, "deployment");
  assert.equal(calls.mail.reply_to_uuid, "original-thread");
  assert.match(calls.mail.body.html, /office@sitesnappreview\.com/);
  assert.match(queries.at(-1).query, /status = 'sent', attachment = NULL/);
});
