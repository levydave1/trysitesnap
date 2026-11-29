import assert from "node:assert/strict";
import test from "node:test";
import { config } from "../server/config.js";
import { runFirstSketchQueue } from "../server/first-sketch.js";
import { configureReplyMailboxes } from "../server/instantly-mailboxes.js";
import { classifyInstantlyReply, processInstantlyReply } from "../server/instantly-replies.js";

test("reply classifier blocks automated, negative and ambiguous mail before sketch creation", () => {
  assert.deepEqual(classifyInstantlyReply({ event_type: "reply_received", reply_text: "Automatic reply: I am out of the office" }), {
    classification: "filtered", reason: "auto_reply", positive: false
  });
  assert.equal(classifyInstantlyReply({ event_type: "reply_received", reply_text: "No thanks, remove me" }).classification, "negative");
  assert.equal(classifyInstantlyReply({ event_type: "reply_received", reply_text: "Can you explain what you mean?" }).classification, "manual_review");
  assert.equal(classifyInstantlyReply({ event_type: "reply_received", reply_text: "Yes, please send the sketch" }).positive, true);
});

test("a positive reply is documented and queues exactly one sketch job", async () => {
  const creates = [];
  const updates = [];
  const raw = { id: "recBusiness0000001", fields: { "Business Name": "Acme Plumbing", Email: "owner@acme.test", "Source System": "overture" } };
  const outgoing = { id: "recOutgoing000001", createdTime: "2026-11-29T08:00:00Z", fields: { "Business ID": [raw.id], "Business Name": "Acme Plumbing", "To Email": "owner@acme.test", "Reply Status": "sent" } };
  const data = {
    async ensureSystemTable() {},
    async getSetting() { return { fields: { "Enabled Mailboxes JSON": '["office@sitesnappreview.com"]' } }; },
    async listRecords(tableId) {
      if (tableId === config.airtable.rawOutscraperTableId) return [raw];
      if (tableId === config.airtable.emailThreadsTableId) return [outgoing];
      return [];
    },
    async createRecord(tableId, fields) {
      const record = { id: tableId === config.airtable.emailThreadsTableId ? "recIncoming000001" : "recGeneration0001", fields };
      creates.push({ tableId, fields, record });
      return record;
    },
    async updateRecordInTable(tableId, id, fields) { updates.push({ tableId, id, fields }); }
  };
  const result = await processInstantlyReply({
    event_type: "reply_received",
    timestamp: "2026-11-29T09:00:00Z",
    lead_email: "owner@acme.test",
    email_account: "office@sitesnappreview.com",
    email_id: "instant-email-1",
    reply_subject: "Re: homepage",
    reply_text: "Yes, please send it over"
  }, { config, data });
  assert.equal(result.classification, "positive");
  assert.equal(result.sketchQueued, true);
  assert.equal(creates.length, 2);
  assert.equal(creates[0].fields.Direction, "incoming");
  assert.equal(creates[1].fields["Delivery Channel"], "instantly_reply");
  assert.equal(creates[1].fields["Instantly Reply Email ID"], "instant-email-1");
  assert.equal(updates[0].fields["Cold Outreach Queue"], "reply_positive");
});

test("mailbox configuration creates an authenticated reply webhook without changing sending accounts", async () => {
  const previous = process.env.INSTANTLY_WEBHOOK_SECRET;
  process.env.INSTANTLY_WEBHOOK_SECRET = "reply-secret";
  const created = [];
  const saved = [];
  const data = {
    async ensureSystemTable() {},
    async getSetting() { return null; },
    async setSetting(_tableId, _key, fields) { saved.push(fields); return { fields }; }
  };
  try {
    const result = await configureReplyMailboxes({
      config,
      data,
      instantly: {
        async listAccounts() { return { items: [{ id: "acc-1", email: "office@sitesnappreview.com", status: 2 }] }; },
        async listWebhooks() { return { items: [] }; },
        async createWebhook(payload) { created.push(payload); return { id: "webhook-1", status: 1, target_hook_url: payload.target_hook_url }; }
      }
    }, ["office@sitesnappreview.com"]);
    assert.deepEqual(result.enabled, ["office@sitesnappreview.com"]);
    assert.equal(created[0].event_type, "reply_received");
    assert.equal(created[0].headers.Authorization, "Bearer reply-secret");
    assert.match(created[0].target_hook_url, /\/api\/instantly-replies$/);
    assert.match(saved[0]["Enabled Mailboxes JSON"], /office@sitesnappreview\.com/);
  } finally {
    if (previous === undefined) delete process.env.INSTANTLY_WEBHOOK_SECRET;
    else process.env.INSTANTLY_WEBHOOK_SECRET = previous;
  }
});

test("first-sketch queue replies in the original Instantly thread when the draft already exists", async () => {
  const replies = [];
  const updates = [];
  const job = {
    id: "recGeneration0001",
    createdTime: "2026-11-29T09:00:00Z",
    fields: {
      "Business ID": "recBusiness000001",
      "Business Name": "Acme Plumbing",
      "Customer Email": "owner@acme.test",
      "Draft Site URL": "existing-preview.vercel.app",
      "Delivery Channel": "instantly_reply",
      "Instantly Reply Email ID": "instant-email-1",
      "Reply Mailbox": "office@sitesnappreview.com",
      "Source Email Thread ID": "recIncoming000001",
      "Sketch Delivery Status": "pending"
    }
  };
  const result = await runFirstSketchQueue({
    config,
    airtable: {
      async listRecords() { return [job]; },
      async getRecord() { return job; },
      async updateRecord(id, fields) { updates.push({ id, fields }); },
      async updateRecordInTable(_tableId, id, fields) { updates.push({ id, fields }); }
    },
    instantly: {
      async replyToEmail(payload) { replies.push(payload); return { id: "sent-reply-1" }; }
    }
  }, { cutoverAt: "2026-11-29T00:00:00Z" });
  assert.equal(result.sketchReplySent, true);
  assert.equal(replies[0].reply_to_uuid, "instant-email-1");
  assert.equal(replies[0].eaccount, "office@sitesnappreview.com");
  assert.match(replies[0].body.html, /existing-preview\.vercel\.app/);
  assert.equal(updates[0].fields["Sketch Delivery Status"], "sent");
  assert.equal(updates[1].fields["Reply Status"], "sketch_sent");
});
