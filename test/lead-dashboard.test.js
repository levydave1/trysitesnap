import assert from "node:assert/strict";
import test from "node:test";
import { config } from "../server/config.js";
import {
  buildDashboardOverview,
  createDashboardSession,
  runRawFirstSketchTest,
  simulatePositiveReplyTest,
  verifyDashboardSession
} from "../server/lead-dashboard.js";

test("raw first-sketch test creates and removes a temporary no-email job", async () => {
  const created = [];
  const deleted = [];
  const data = {
    async getRecordFromTable(tableId, recordId) {
      assert.equal(tableId, config.airtable.rawOutscraperTableId);
      assert.equal(recordId, "rec1234567890abcd");
      return { id: recordId, fields: { "Business Name": "Beyond Beauty Med" } };
    },
    async createRecord(tableId, fields) {
      created.push({ tableId, fields });
      return { id: "recTemporaryJob1", fields };
    },
    async deleteRecordsFromTable(tableId, ids) {
      deleted.push({ tableId, ids });
      return ids;
    }
  };
  const result = await runRawFirstSketchTest({ config, data }, {
    rawRecordId: "rec1234567890abcd",
    runSketch: async (recordId, dependencies, options) => {
      assert.equal(recordId, "recTemporaryJob1");
      assert.equal(dependencies.mail, null);
      assert.deepEqual(options, { testMode: true, skipEmail: true });
      return { success: true, draftUrl: "https://preview.vercel.app", recipient: null, emailSkipped: true };
    }
  });
  assert.equal(created.length, 1);
  assert.equal(created[0].fields["Delivery Channel"], "dashboard_raw_test");
  assert.equal(result.temporaryJobDeleted, true);
  assert.deepEqual(deleted, [{ tableId: config.airtable.tableId, ids: ["recTemporaryJob1"] }]);
});

test("dashboard sessions are signed, expire, and reject tampering", () => {
  const key = "a-long-dashboard-access-key-for-tests";
  const token = createDashboardSession(key, { now: 1_000_000 });
  assert.equal(verifyDashboardSession(token, key, { now: 1_001_000 }), true);
  assert.equal(verifyDashboardSession(`${token}x`, key, { now: 1_001_000 }), false);
  assert.equal(verifyDashboardSession(token, "different-key", { now: 1_001_000 }), false);
  assert.equal(verifyDashboardSession(token, key, { now: 1_000_000 + 13 * 60 * 60 * 1000 }), false);
});

test("dashboard overview combines Airtable history with live lead, email, and site state", async () => {
  const tables = [
    { id: config.airtable.rawOutscraperTableId, name: "Raw Outscraper", recordCount: 5961, importedCount: 5911, liveCount: 50 },
    { id: config.airtable.emailThreadsTableId, name: "Email Threads", recordCount: 4226, importedCount: 4225, liveCount: 1 },
    { id: config.airtable.tableId, name: "Generation Jobs", recordCount: 93, importedCount: 92, liveCount: 1 },
    { id: "tblOrders", name: "Orders Domains", recordCount: 1, importedCount: 1, liveCount: 0 },
    { id: "tblBusinesses", name: "Businesses", recordCount: 38, importedCount: 38, liveCount: 0 }
  ];
  const data = {
    async listTables() { return tables; },
    async listRecords(tableId) {
      if (tableId === config.airtable.rawOutscraperTableId) return [
        { id: "recPending", createdTime: "2026-11-24T10:00:00Z", fields: { "Business Name": "Pending Co", "Source System": "overture", "Lead Decision": "pending_verification", "Email Validation Status": "PENDING_EXTERNAL_VERIFICATION", "Website Quality Decision": "eligible", "Website Quality AI Cost USD": 0.00031 } },
        { id: "recApproved", createdTime: "2026-11-23T10:00:00Z", fields: { "Business Name": "Approved Co", "Source System": "outscraper", "Lead Decision": "approved", "Email Validation Status": "GOOD" } }
      ];
      if (tableId === config.airtable.emailThreadsTableId) return [
        { id: "recThread", createdTime: "2026-11-24T11:00:00Z", fields: { "Business Name": "Approved Co", "Reply Status": "queued" } }
      ];
      return [
        { id: "recJob", createdTime: "2026-11-24T12:00:00Z", fields: { "Business Name": "Approved Co", "Generation Status": "complete", "Draft Site URL": "https://example.com" } }
      ];
    }
  };
  const overview = await buildDashboardOverview(data, config);
  assert.equal(overview.summary.totalRecords, 10319);
  assert.equal(overview.summary.importedFromAirtable, 10267);
  assert.equal(overview.summary.managedLocally, 52);
  assert.equal(overview.summary.pendingVerification, 1);
  assert.equal(overview.summary.websiteQualityEligible, 1);
  assert.equal(overview.summary.websiteQualityPending, 0);
  assert.equal(overview.summary.candidates, 0);
  assert.equal(overview.summary.approved, 1);
  assert.equal(overview.summary.queuedInInstantly, 1);
  assert.equal(overview.summary.sketches, 1);
  assert.equal(overview.recent.leads[0].businessName, "Pending Co");
});

test("dashboard overview uses Neon aggregates instead of downloading every record", async () => {
  let listRecordCalls = 0;
  const data = {
    async listTables() {
      return [{ id: "tblRaw", recordCount: 6000, importedCount: 5900, liveCount: 100 }];
    },
    async listRecords() {
      listRecordCalls += 1;
      throw new Error("dashboard must not download full tables");
    },
    async dashboardSnapshot() {
      return {
        summary: { leads: 6000, pendingVerification: 50, generationJobs: 10, sketches: 3 },
        breakdowns: { sources: {}, leadDecisions: {}, leadStatuses: {}, enrichment: {}, verification: {}, websiteQuality: {}, emailThreads: {}, generation: {} },
        activity: { leadsByDay: [], emailsByDay: [] },
        recent: {
          leads: [{ id: "recLead", createdTime: "2026-12-01T10:00:00Z", fields: { "Business Name": "Lean dashboard" } }],
          emailThreads: [],
          generationJobs: []
        }
      };
    }
  };
  const overview = await buildDashboardOverview(data, config);
  assert.equal(listRecordCalls, 0);
  assert.equal(overview.summary.totalRecords, 6000);
  assert.equal(overview.summary.pendingVerification, 50);
  assert.equal(overview.recent.leads[0].businessName, "Lean dashboard");
});

test("dashboard safely simulates a positive reply for a historical Instantly lead and redirects only to the test inbox", async () => {
  const raw = [{
    id: "recLead",
    createdTime: "2026-11-29T08:00:00Z",
    fields: {
      "Business Name": "Ready Roofing",
      Email: "owner@ready-roofing.test",
      Website: "https://ready-roofing.test",
      Category: "Roofing",
      "Source System": "legacy_instantly"
    }
  }];
  const threads = [{
    id: "recOutgoing",
    createdTime: "2026-11-29T09:00:00Z",
    fields: {
      "Business ID": ["recLead"],
      "Business Name": "Ready Roofing",
      "To Email": "owner@ready-roofing.test",
      Subject: "Ready Roofing website",
      "Reply Status": "queued",
      "Queued At": "2026-11-29T09:00:00Z",
      "Instantly Lead ID": "instant-lead-1"
    }
  }];
  const jobs = [];
  const rawWrites = [];
  const jobWrites = [];
  const data = {
    async listRecords(tableId) {
      if (tableId === config.airtable.rawOutscraperTableId) return raw;
      if (tableId === config.airtable.emailThreadsTableId) return threads;
      return jobs;
    },
    async createRecord(tableId, fields) {
      const record = { id: tableId === config.airtable.emailThreadsTableId ? "recIncoming" : "recTestJob", createdTime: "2026-11-29T10:00:00Z", fields };
      if (tableId === config.airtable.emailThreadsTableId) threads.push(record);
      else jobs.push(record);
      return record;
    },
    async updateRecordInTable(tableId, id, fields) {
      if (tableId === config.airtable.rawOutscraperTableId) rawWrites.push({ id, fields });
      if (tableId === config.airtable.tableId) jobWrites.push({ id, fields });
      return { id, fields };
    }
  };
  let generatedJobId = "";
  const result = await simulatePositiveReplyTest({
    config,
    data,
    readMailboxSettings: async () => ({ enabled: ["sitesnap@example.com"] }),
    mail: { async send() {} }
  }, {
    messageId: "sitesnap-test-reply-1",
    now: "2026-11-29T10:00:00Z",
    runSketch: async (recordId, dependencies, options) => {
      generatedJobId = recordId;
      assert.equal(options.testMode, true);
      assert.ok(dependencies.mail);
      return {
        draftUrl: "https://ready-roofing-preview.vercel.app",
        recipient: config.firstSketch.testRecipient
      };
    }
  });

  assert.equal(result.businessName, "Ready Roofing");
  assert.equal(result.recipient, config.firstSketch.testRecipient);
  assert.equal(result.emailSent, true);
  assert.equal(generatedJobId, "recTestJob");
  assert.equal(rawWrites.length, 0);
  assert.equal(threads.at(-1).fields["Reply Status"], "test_positive");
  assert.equal(threads.at(-1).fields.Classification, "test_positive");
  assert.equal(jobs[0].fields["Customer Email"], config.firstSketch.testRecipient);
  assert.equal(jobs[0].fields["Delivery Channel"], "dashboard_test");
  assert.equal(jobWrites.at(-1).fields["Sketch Delivery Status"], "sent");
});
