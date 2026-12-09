import assert from "node:assert/strict";
import test from "node:test";
import {
  auditExistingBacklog,
  backlogDraftVersion,
  markExistingUnsentBacklog,
  prepareExistingBacklogDrafts,
  runDailyColdOutreachBatch,
  uploadPreparedBacklogDrafts,
  verifyExistingBacklog
} from "../server/backlog-preparation.js";
import { config } from "../server/config.js";

const dns = {
  async resolveMx(domain) { return [{ priority: 10, exchange: `mail.${domain}` }]; },
  async resolve4() { return []; },
  async resolve6() { return []; }
};

test("daily outreach uses the filtered Neon pipeline snapshot", async () => {
  let snapshotCalls = 0;
  const result = await runDailyColdOutreachBatch({
    config,
    data: {
      async coldOutreachSnapshot() {
        snapshotCalls += 1;
        return {
          rawRecords: [], threadRecords: [],
          rawTableId: config.airtable.rawOutscraperTableId,
          threadTableId: config.airtable.emailThreadsTableId
        };
      },
      async listRecords() { throw new Error("full-table read must not be used"); }
    },
    millionVerifier: { async verifyEmail() { throw new Error("no candidate should be verified"); } },
    instantly: { async listLeads() { return { items: [] }; } }
  }, { now: new Date("2026-12-09T08:00:00Z"), dailyLimit: 100 });
  assert.equal(snapshotCalls, 1);
  assert.equal(result.uploadedToday, 0);
  assert.equal(result.verification.selected, 0);
});

function raw(id, overrides = {}) {
  return {
    id,
    createdTime: `2026-01-${id.slice(-2).padStart(2, "0")}T00:00:00.000Z`,
    fields: {
      "Source System": "outscraper",
      "Business Name": `Business ${id}`,
      Email: `${id}@example.test`,
      "Email Status": "not_started",
      "Email Eligible": "yes",
      "Website Quality Decision": "eligible",
      ...overrides
    }
  };
}

function thread(id, email, status = "sent") {
  return { id: `thread-${id}`, fields: { "Business ID": [id], "To Email": email, "Reply Status": status } };
}

test("backlog audit excludes direct website inquiries and already-contacted records", async () => {
  const rawRecords = [
    raw("rec01"),
    raw("rec02", { Email: "" }),
    raw("rec03"),
    raw("rec04", { "Source System": "site" })
  ];
  const result = await auditExistingBacklog({}, {
    rawRecords,
    threadRecords: [thread("rec03", "rec03@example.test")]
  });
  assert.equal(result.directWebsiteExcluded, 1);
  assert.equal(result.untouched, 2);
  assert.equal(result.withEmail, 1);
  assert.equal(result.withoutEmail, 1);
  assert.equal(result.pendingPaidVerification, 1);
});

test("backlog scans request only the fields needed by the outreach pipeline", async () => {
  let rawOptions;
  await auditExistingBacklog({
    config,
    data: {
      async listRecords(tableId, options) {
        if (tableId === config.airtable.rawOutscraperTableId) rawOptions = options;
        return [];
      }
    }
  });
  assert.ok(rawOptions.fields.includes("Email"));
  assert.ok(rawOptions.fields.includes("Website Quality Decision"));
  assert.equal(rawOptions.fields.includes("About JSON"), false);
  assert.equal(rawOptions.fields.includes("Email Validation Raw JSON"), false);
});

test("backlog verification checks unique uncontacted Outscraper and Overture leads", async () => {
  const updates = [];
  let calls = 0;
  const rawRecords = [
    raw("rec01", { Email: "owner@acme.test" }),
    raw("rec02", { Email: "contacted@acme.test" }),
    raw("rec03", { Email: "site@acme.test", "Source System": "site" }),
    raw("rec04", { Email: "overture@acme.test", "Source System": "overture", "Lead Decision": "pending_verification", "Website Quality Decision": "eligible" })
  ];
  const result = await verifyExistingBacklog({
    config,
    data: {
      async listRecords(tableId) {
        return tableId === config.airtable.rawOutscraperTableId
          ? rawRecords
          : [thread("rec02", "contacted@acme.test")];
      },
      async updateRecordInTable(tableId, id, fields) { updates.push({ tableId, id, fields }); }
    },
    millionVerifier: {
      async verifyEmail() {
        calls += 1;
        return { email: "owner@acme.test", result: "ok", quality: "good", error: "" };
      }
    }
  }, { dns, now: new Date("2026-11-25T10:00:00.000Z") });
  assert.equal(result.selected, 2);
  assert.equal(result.approved, 2);
  assert.equal(calls, 2);
  assert.equal(updates.length, 2);
  assert.equal(updates[0].id, "rec01");
  assert.equal(updates[0].fields["Email Validation Provider"], "millionverifier");
});

test("backlog draft preparation stores a draft without initializing or calling Instantly", async () => {
  const created = [];
  const updates = [];
  const approved = raw("rec01", {
    Email: "owner@acme.test",
    "Lead Decision": "approved",
    "Email Eligible": "yes",
    "Email Status": "verified",
    "Email Validation Status": "OK",
    "Email Validation Provider": "millionverifier",
    "Email Validation Checked At": "2026-11-25T09:00:00.000Z",
    "Email Catch All": "no",
    "Email Disposable": "no",
    "Email Risky": "no"
  });
  const result = await prepareExistingBacklogDrafts({
    config,
    data: {
      async listRecords(tableId) { return tableId === config.airtable.rawOutscraperTableId ? [approved] : []; },
      async createRecord(tableId, fields) { created.push({ tableId, fields }); return { id: "recDraft" }; },
      async updateRecordInTable(tableId, id, fields) { updates.push({ tableId, id, fields }); }
    },
    claude: {
      async writeEmail() { return { subject: "Quick question", body: "Would you like to see a tailored homepage concept?" }; }
    }
  }, { now: new Date("2026-11-25T10:00:00.000Z") });
  assert.equal(result.drafted, 1);
  assert.equal(result.errors, 0);
  assert.equal(created.length, 1);
  assert.equal(created[0].tableId, config.airtable.emailThreadsTableId);
  assert.equal(created[0].fields[config.airtable.emailThreadFields.status], "draft");
  assert.equal(created[0].fields[config.airtable.emailThreadFields.rawBusinessRecord][0], "rec01");
  assert.equal(created[0].fields["Draft Model Provider"], "claude");
  assert.equal(updates[0].fields["Draft Status"], "prepared");
});

test("backlog draft preparation includes externally verified Overture records", async () => {
  const created = [];
  const approved = raw("rec01", {
    "Source System": "overture",
    Email: "owner@acme.test",
    "Lead Decision": "approved",
    "Email Eligible": "yes",
    "Email Status": "verified",
    "Email Validation Status": "OK",
    "Email Validation Provider": "millionverifier",
    "Email Validation Checked At": "2026-11-25T09:00:00.000Z"
  });
  const result = await prepareExistingBacklogDrafts({
    config,
    data: {
      async listRecords(tableId) { return tableId === config.airtable.rawOutscraperTableId ? [approved] : []; },
      async createRecord(tableId, fields) { created.push({ tableId, fields }); return { id: "recDraft" }; },
      async updateRecordInTable() {}
    },
    claude: { async writeEmail() { return { subject: "Homepage idea", body: "Would you like a free, no-obligation homepage concept?" }; } }
  }, { now: new Date("2026-11-25T10:00:00.000Z") });
  assert.equal(result.drafted, 1);
  assert.equal(created[0].fields["Draft Source"], "existing_backlog");
});

test("backlog draft preparation falls back to Groq only when Claude credits are exhausted", async () => {
  const created = [];
  const approved = raw("rec01", {
    Email: "owner@acme.test",
    "Lead Decision": "approved",
    "Email Eligible": "yes",
    "Email Status": "verified",
    "Email Validation Status": "OK",
    "Email Validation Provider": "millionverifier",
    "Email Validation Checked At": "2026-11-25T09:00:00.000Z"
  });
  const failure = new Error("claude request failed (400)");
  failure.code = "CLAUDE_UPSTREAM_ERROR";
  failure.upstreamStatus = 400;
  failure.upstreamDetails = "Your credit balance is too low to access the Anthropic API.";
  const result = await prepareExistingBacklogDrafts({
    config,
    data: {
      async listRecords(tableId) { return tableId === config.airtable.rawOutscraperTableId ? [approved] : []; },
      async createRecord(tableId, fields) { created.push({ tableId, fields }); return { id: "recDraft" }; },
      async updateRecordInTable() {}
    },
    claude: { async writeEmail() { throw failure; } },
    groq: { async writeEmail() { return { subject: "Homepage idea", body: "Would you like a free, no-obligation homepage concept?" }; } }
  }, { now: new Date("2026-11-25T10:00:00.000Z") });
  assert.equal(result.drafted, 1);
  assert.equal(result.errors, 0);
  assert.equal(created[0].fields["Draft Model Provider"], "groq");
});

test("backlog draft preparation stops after a successful Groq fallback", async () => {
  const created = [];
  let groqCalls = 0;
  const approved = raw("rec01", {
    Email: "owner@acme.test",
    "Lead Decision": "approved",
    "Email Eligible": "yes",
    "Email Status": "verified",
    "Email Validation Status": "OK",
    "Email Validation Provider": "millionverifier",
    "Email Validation Checked At": "2026-11-25T09:00:00.000Z"
  });
  const failure = Object.assign(new Error("claude credits"), {
    code: "CLAUDE_UPSTREAM_ERROR",
    upstreamStatus: 400,
    upstreamDetails: "Your credit balance is too low to access the Anthropic API."
  });
  const result = await prepareExistingBacklogDrafts({
    config,
    data: {
      async listRecords(tableId) { return tableId === config.airtable.rawOutscraperTableId ? [approved] : []; },
      async createRecord(tableId, fields) { created.push({ tableId, fields }); return { id: "recDraft" }; },
      async updateRecordInTable() {}
    },
    claude: { async writeEmail() { throw failure; } },
    groq: { async writeEmail() { groqCalls += 1; return { subject: "Homepage idea", body: "Would you like to see a homepage concept?" }; } }
  }, { now: new Date("2026-11-25T10:00:00.000Z") });
  assert.equal(result.drafted, 1);
  assert.equal(created[0].fields["Draft Model Provider"], "groq");
  assert.equal(groqCalls, 1);
});

test("backlog draft preparation uses a quality-gated deterministic fallback when both AI providers are unavailable", async () => {
  const created = [];
  const approved = raw("rec01", {
    "First Name": "Sam",
    "Business Name": "Acme Roofing",
    Email: "owner@acme.test",
    "Lead Decision": "approved",
    "Email Eligible": "yes",
    "Email Status": "verified",
    "Email Validation Status": "OK",
    "Email Validation Provider": "millionverifier",
    "Email Validation Checked At": "2026-11-25T09:00:00.000Z"
  });
  const claudeFailure = new Error("claude request failed (400)");
  claudeFailure.code = "CLAUDE_UPSTREAM_ERROR";
  claudeFailure.upstreamStatus = 400;
  claudeFailure.upstreamDetails = "Your credit balance is too low to access the Anthropic API.";
  const groqFailure = new Error("groq request failed (402)");
  groqFailure.code = "GROQ_UPSTREAM_ERROR";
  groqFailure.upstreamStatus = 402;
  groqFailure.upstreamDetails = "Provider credits are depleted.";
  const result = await prepareExistingBacklogDrafts({
    config,
    data: {
      async listRecords(tableId) { return tableId === config.airtable.rawOutscraperTableId ? [approved] : []; },
      async createRecord(tableId, fields) { created.push({ tableId, fields }); return { id: "recDraft" }; },
      async updateRecordInTable() {}
    },
    claude: { async writeEmail() { throw claudeFailure; } },
    groq: { async writeEmail() { throw groqFailure; } }
  }, { now: new Date("2026-11-25T10:00:00.000Z") });
  assert.equal(result.drafted, 1);
  assert.equal(result.errors, 0);
  assert.equal(created.length, 1);
  assert.equal(created[0].fields["Draft Model Provider"], "deterministic");
  assert.match(created[0].fields[config.airtable.emailThreadFields.body], /at no cost and with no obligation/i);
});

test("existing backlog drafts are idempotent", async () => {
  const approved = raw("rec01", {
    Email: "owner@acme.test",
    "Lead Decision": "approved",
    "Email Eligible": "yes",
    "Email Status": "verified",
    "Email Validation Status": "OK",
    "Email Validation Provider": "millionverifier",
    "Email Validation Checked At": "2026-11-25T09:00:00.000Z"
  });
  const result = await prepareExistingBacklogDrafts({
    config,
    data: {
      async listRecords(tableId) {
        return tableId === config.airtable.rawOutscraperTableId
          ? [approved]
          : [{ ...thread("rec01", "owner@acme.test", "draft"), fields: { ...thread("rec01", "owner@acme.test", "draft").fields, "Draft Prompt Version": backlogDraftVersion } }];
      }
    }
  }, { dryRun: true, now: new Date("2026-11-25T10:00:00.000Z") });
  assert.equal(result.selected, 0);
});

test("backlog draft errors expose safe diagnostics when storing the finished draft fails", async () => {
  let creates = 0;
  const approved = raw("rec01", {
    Email: "owner@acme.test",
    "Lead Decision": "approved",
    "Email Eligible": "yes",
    "Email Status": "verified",
    "Email Validation Status": "OK",
    "Email Validation Provider": "millionverifier",
    "Email Validation Checked At": "2026-11-25T09:00:00.000Z"
  });
  const failure = new Error("claude request failed (400)");
  failure.code = "CLAUDE_UPSTREAM_ERROR";
  failure.upstreamStatus = 400;
  failure.upstreamDetails = "Invalid structured output schema";
  const result = await prepareExistingBacklogDrafts({
    config,
    data: {
      async listRecords(tableId) { return tableId === config.airtable.rawOutscraperTableId ? [approved] : []; },
      async createRecord() {
        creates += 1;
        const error = new Error("draft storage failed (400)");
        error.code = "DATA_WRITE_ERROR";
        error.upstreamStatus = 400;
        error.upstreamDetails = "Invalid structured output schema";
        throw error;
      }
    },
    claude: { async writeEmail() { throw failure; } }
  }, { now: new Date("2026-11-25T10:00:00.000Z") });
  assert.equal(result.drafted, 0);
  assert.equal(result.errors, 1);
  assert.equal(result.results[0].code, "DATA_WRITE_ERROR");
  assert.equal(result.results[0].upstreamStatus, 400);
  assert.equal(result.results[0].details, "Invalid structured output schema");
  assert.equal(creates, 1);
});

test("a backlog cooldown with no eligible records does not fall back to immediate retries", async () => {
  let calls = 0;
  const coolingDown = raw("rec01", {
    Email: "owner@acme.test",
    "Lead Decision": "pending_verification",
    "Email Status": "pending_external_verification",
    "Email Verification Last Attempt At": "2026-11-25T09:30:00.000Z"
  });
  const result = await verifyExistingBacklog({
    config,
    data: {
      async listRecords(tableId) { return tableId === config.airtable.rawOutscraperTableId ? [coolingDown] : []; },
      async updateRecordInTable() { throw new Error("must not update"); }
    },
    millionVerifier: { async verifyEmail() { calls += 1; return {}; } }
  }, { dns, now: new Date("2026-11-25T10:00:00.000Z") });
  assert.equal(result.backlogRemainingBeforeRun, 0);
  assert.equal(result.selected, 0);
  assert.equal(calls, 0);
});

test("unsent backlog marking excludes site inquiries and blocks duplicate emails", async () => {
  const updates = [];
  const verified = {
    "Lead Decision": "approved",
    "Email Eligible": "yes",
    "Email Validation Status": "GOOD",
    "Email Validation Provider": "millionverifier",
    "Email Validation Checked At": "2026-11-29T08:00:00Z",
    "Email Catch All": "no",
    "Email Disposable": "no",
    "Email Risky": "no"
  };
  const records = [
    raw("rec01", { Email: "ready@acme.test", ...verified }),
    raw("rec02", { Email: "pending@acme.test" }),
    raw("rec03", { Email: "ready@acme.test" }),
    raw("rec04", { "Source System": "site", Email: "direct@acme.test" })
  ];
  const result = await markExistingUnsentBacklog({
    config,
    data: {
      async listRecords(tableId) { return tableId === config.airtable.rawOutscraperTableId ? records : []; },
      async updateRecordsInTable(_tableId, batch) { updates.push(...batch); return batch; }
    }
  }, { now: new Date("2026-11-29T10:00:00Z") });
  assert.equal(result.scanned, 3);
  assert.equal(result.counts.ready_for_copy, 1);
  assert.equal(result.counts.pending_verification, 1);
  assert.equal(result.counts.duplicate_blocked, 1);
  assert.equal(updates.some((update) => update.id === "rec04"), false);
});

test("only a current verified lead with a stored draft is uploaded to Instantly", async () => {
  const calls = [];
  const verified = raw("rec01", {
    Email: "owner@acme.test",
    "Lead Decision": "approved",
    "Email Eligible": "yes",
    "Email Validation Status": "GOOD",
    "Email Validation Provider": "millionverifier",
    "Email Validation Checked At": "2026-11-29T08:00:00Z",
    "Email Catch All": "no",
    "Email Disposable": "no",
    "Email Risky": "no"
  });
  const draft = {
    id: "recDraft",
    createdTime: "2026-11-29T09:00:00Z",
    fields: {
      "Business ID": [verified.id],
      "Business Name": "Acme",
      "To Email": "owner@acme.test",
      Subject: "Acme homepage",
      Body: "Stored copy exists before upload",
      "Reply Status": "draft",
      "Draft Prompt Version": backlogDraftVersion
    }
  };
  const result = await uploadPreparedBacklogDrafts({
    config,
    data: {
      async listRecords(tableId) { return tableId === config.airtable.rawOutscraperTableId ? [verified] : [draft]; },
      async updateRecordInTable(tableId, id, fields) { calls.push(["update", tableId, id, fields]); }
    },
    instantly: {
      async createLead(payload) { calls.push(["instantly", payload]); return { id: "instant-lead-1" }; },
      async listLeads() { return { items: [] }; }
    }
  }, { now: new Date("2026-11-29T10:00:00Z") });
  assert.equal(result.uploaded, 1);
  assert.equal(calls[0][0], "instantly");
  assert.equal(calls[0][1].custom_variables.emailBody, "Stored copy exists before upload");
  assert.equal(calls[0][1].verify_leads_on_import, false);
  assert.equal(calls[1][3][config.airtable.emailThreadFields.status], "queued");
  assert.equal(calls[2][3]["Cold Outreach Queue"], "queued_in_instantly");
});

test("a legacy RECEIVING result can never be uploaded to Instantly", async () => {
  let instantlyCalls = 0;
  const legacy = raw("rec01", {
    Email: "owner@acme.test",
    "Lead Decision": "approved",
    "Email Eligible": "yes",
    "Email Validation Status": "RECEIVING",
    "Email Validation Provider": "outscraper"
  });
  const draft = {
    id: "recDraft",
    createdTime: "2026-11-29T09:00:00Z",
    fields: {
      "Business ID": [legacy.id],
      "To Email": "owner@acme.test",
      Subject: "Acme homepage",
      Body: "This draft must remain blocked",
      "Reply Status": "draft",
      "Draft Prompt Version": backlogDraftVersion
    }
  };
  const result = await uploadPreparedBacklogDrafts({
    config,
    data: {
      async listRecords(tableId) { return tableId === config.airtable.rawOutscraperTableId ? [legacy] : [draft]; },
      async updateRecordInTable() { throw new Error("must not update"); }
    },
    instantly: {
      async createLead() { instantlyCalls += 1; return { id: "must-not-exist" }; },
      async listLeads() { instantlyCalls += 1; return { items: [] }; }
    }
  }, { now: new Date("2026-11-29T10:00:00Z") });
  assert.equal(result.selected, 0);
  assert.equal(result.uploaded, 0);
  assert.equal(instantlyCalls, 0);
});

test("GOOD without a provider and recent verification timestamp stays blocked", async () => {
  let instantlyCalls = 0;
  const incomplete = raw("rec01", {
    Email: "owner@acme.test",
    "Lead Decision": "approved",
    "Email Eligible": "yes",
    "Email Validation Status": "GOOD"
  });
  const draft = {
    id: "recDraft",
    createdTime: "2026-11-29T09:00:00Z",
    fields: {
      "Business ID": [incomplete.id],
      "To Email": "owner@acme.test",
      Subject: "Acme homepage",
      Body: "This draft must remain blocked",
      "Reply Status": "draft",
      "Draft Prompt Version": backlogDraftVersion
    }
  };
  const result = await uploadPreparedBacklogDrafts({
    config,
    data: {
      async listRecords(tableId) { return tableId === config.airtable.rawOutscraperTableId ? [incomplete] : [draft]; },
      async updateRecordInTable() { throw new Error("must not update"); }
    },
    instantly: {
      async createLead() { instantlyCalls += 1; return { id: "must-not-exist" }; },
      async listLeads() { instantlyCalls += 1; return { items: [] }; }
    }
  }, { now: new Date("2026-11-29T10:00:00Z") });
  assert.equal(result.selected, 0);
  assert.equal(result.uploaded, 0);
  assert.equal(instantlyCalls, 0);
});
