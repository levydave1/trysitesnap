import assert from "node:assert/strict";
import test from "node:test";
import { airtableFieldNamesByTable, config } from "../server/config.js";
import { createPostgresDataClient } from "../server/data-store.js";

function fakeDatabase() {
  const records = [
    {
      id: "recAAAAAAAAAAAAAA",
      table_id: config.airtable.tableId,
      created_at: "2026-10-02T00:00:00.000Z",
      fields: { "Business Name": "Later", "Business ID": "recBBBBBBBBBBBBBB", "Draft Site URL": "", Notes: "" }
    },
    {
      id: "recCCCCCCCCCCCCCC",
      table_id: config.airtable.tableId,
      created_at: "2026-10-01T00:00:00.000Z",
      fields: { "Business Name": "Earlier", "Business ID": "recDDDDDDDDDDDDDD", "Draft Site URL": "", Notes: "" }
    },
    {
      id: "recEEEEEEEEEEEEEE",
      table_id: config.airtable.emailThreadsTableId,
      created_at: "2026-10-03T00:00:00.000Z",
      fields: { "Business ID": "recRawRawRawRaw01", "To Email": "owner@example.com", "Reply Status": "sent" }
    }
  ];
  const calls = [];
  async function query(text, values) {
    calls.push({ text, values });
    if (/^SELECT COUNT\(\*\)::bigint AS record_count FROM sitesnap_records/m.test(text)) {
      return [{ record_count: String(records.length) }];
    }
    if (/^SELECT id, fields, created_at FROM sitesnap_records WHERE id=/m.test(text)) {
      return records.filter((record) => record.id === values[0] && record.table_id === values[1]);
    }
    if (/FROM sitesnap_records\s+WHERE table_id=\$1/m.test(text)) {
      const names = values[1] ? JSON.parse(values[1]) : null;
      return records.filter((record) => record.table_id === values[0]).map((record) => ({
        ...record,
        fields: names
          ? Object.fromEntries(Object.entries(record.fields).filter(([name]) => names.includes(name)))
          : record.fields
      }));
    }
    if (/^UPDATE sitesnap_records/m.test(text)) {
      const record = records.find((item) => item.id === values[0] && item.table_id === values[1]);
      if (!record) return [];
      Object.assign(record.fields, JSON.parse(values[2]));
      return [record];
    }
    if (/^INSERT INTO sitesnap_records/m.test(text)) {
      const created = [];
      for (let index = 0; index < values.length; index += 4) {
        const record = {
          id: values[index], table_id: values[index + 1],
          fields: JSON.parse(values[index + 2]), created_at: values[index + 3]
        };
        records.push(record);
        created.push(record);
      }
      return created;
    }
    throw new Error(`Unexpected query: ${text}`);
  }
  return { calls, query, records };
}

function client(database) {
  return createPostgresDataClient({
    defaultTableId: config.airtable.tableId,
    fieldNamesByTable: airtableFieldNamesByTable,
    queryImpl: database.query
  });
}

test("Postgres data store preserves Airtable field-ID reads", async () => {
  const database = fakeDatabase();
  const store = client(database);
  const records = await store.listRecords(config.airtable.emailThreadsTableId, {
    fields: [
      config.airtable.emailThreadFields.rawBusinessRecord,
      config.airtable.emailThreadFields.recipientEmail,
      config.airtable.emailThreadFields.status
    ],
    returnFieldsByFieldId: true
  });
  assert.deepEqual(records[0].fields, {
    [config.airtable.emailThreadFields.rawBusinessRecord]: "recRawRawRawRaw01",
    [config.airtable.emailThreadFields.recipientEmail]: "owner@example.com",
    [config.airtable.emailThreadFields.status]: "sent"
  });
  assert.match(database.calls[0].text, /jsonb_each/);
});

test("Postgres data store applies a simple record limit inside Neon", async () => {
  const database = fakeDatabase();
  const store = client(database);
  await store.listRecords(config.airtable.emailThreadsTableId, {
    fields: ["Business ID", "To Email"],
    maxRecords: 1
  });
  assert.match(database.calls[0].text, /LIMIT \$3/);
  assert.equal(database.calls[0].values[2], 1);
});

test("Postgres data store fetches only explicitly requested record IDs", async () => {
  const calls = [];
  const store = createPostgresDataClient({
    defaultTableId: config.airtable.tableId,
    fieldNamesByTable: airtableFieldNamesByTable,
    queryImpl: async (text, values) => {
      calls.push({ text, values });
      return [{ id: "recTarget", created_at: "2026-12-08T00:00:00Z", fields: { "Business Name": "Target" } }];
    }
  });
  const records = await store.listRecordsByIds(config.airtable.rawOutscraperTableId, ["recTarget", "recTarget"], {
    fields: ["Business Name"]
  });
  assert.deepEqual(records.map((record) => record.id), ["recTarget"]);
  assert.match(calls[0].text, /id=ANY\(\$2::text\[\]\)/);
  assert.deepEqual(calls[0].values[1], ["recTarget"]);
  assert.deepEqual(JSON.parse(calls[0].values[2]), ["Business Name"]);
});

test("Postgres data store selects only the next eligible first-sketch job", async () => {
  const calls = [];
  const store = createPostgresDataClient({
    defaultTableId: config.airtable.tableId,
    fieldNamesByTable: airtableFieldNamesByTable,
    queryImpl: async (text, values) => {
      calls.push({ text, values });
      return [];
    }
  });
  assert.equal(await store.nextFirstSketchQueueRecord(config.airtable.tableId, {
    fields: ["Business ID", "Sketch Delivery Status"],
    cutoverAt: "2026-12-01T00:00:00Z",
    recordId: "recABCDEFGHIJKLMN"
  }), null);
  assert.match(calls[0].text, /created_at>\$3::timestamptz/);
  assert.match(calls[0].text, /id=\$5/);
  assert.match(calls[0].text, /_sketch_lease_until.*<=now\(\)/);
  assert.equal(calls[0].values[4], "recABCDEFGHIJKLMN");
  assert.match(calls[0].text, /LIMIT 1/);
});

test("Postgres sketch claims use one conditional update and release only the matching lease", async () => {
  const calls = [];
  const table = config.airtable.tableId;
  const id = "recABCDEFGHIJKLMN";
  const store = createPostgresDataClient({
    defaultTableId: table,
    queryImpl: async (text, values) => {
      calls.push({ text, values });
      return calls.length === 1 ? [{ id }] : [];
    }
  });
  const token = await store.claimFirstSketchQueueRecord(table, id, { terminalStatuses: ["sent", "sending"], trigger: "website" });
  assert.match(token, /^[a-f0-9]{32}$/);
  assert.match(calls[0].text, /UPDATE sitesnap_records[\s\S]+_sketch_lease_until.*<=now\(\)[\s\S]+RETURNING id/);
  assert.deepEqual(calls[0].values, [table, id, token, ["sent", "sending"], "website"]);
  assert.equal(await store.claimFirstSketchQueueRecord(table, id, { terminalStatuses: ["sent", "sending"], trigger: "worker" }), null);
  await store.releaseFirstSketchQueueRecord(table, id, token);
  assert.match(calls[2].text, /fields->>'_sketch_lease_token'=\$3/);
  assert.deepEqual(calls[2].values, [table, id, token]);
});

test("Postgres pipeline snapshots filter and limit work inside Neon", async () => {
  const calls = [];
  const store = createPostgresDataClient({
    defaultTableId: config.airtable.tableId,
    fieldNamesByTable: airtableFieldNamesByTable,
    queryImpl: async (text, values) => {
      calls.push({ text, values });
      return [];
    }
  });
  await store.coldOutreachSnapshot({
    rawTableId: config.airtable.rawOutscraperTableId,
    threadTableId: config.airtable.emailThreadsTableId,
    rawFields: ["Email", "Lead Decision"],
    threadFields: ["Business ID", "Reply Status"],
    queuedSince: "2026-12-08T00:00:00Z"
  });
  await store.enrichmentSnapshot(config.airtable.rawOutscraperTableId, {
    fields: ["Email", "Email Enrichment Status"], limit: 15, now: "2026-12-09T00:00:00Z"
  });
  await store.verificationSnapshot(config.airtable.rawOutscraperTableId, {
    fields: ["Email", "Lead Decision"], limit: 25, sourceSystems: ["overture"]
  });
  assert.equal(calls.length, 6);
  assert.match(calls[0].text, /NOT EXISTS/);
  assert.match(calls[2].text, /LIMIT \$6/);
  assert.match(calls[4].text, /LIMIT \$5/);
  assert.match(calls[3].text, /SELECT id, LOWER\(fields->>'Email'\) AS email/);
});

test("Postgres data store translates Airtable field IDs on writes", async () => {
  const database = fakeDatabase();
  const store = client(database);
  const result = await store.updateRecord("recAAAAAAAAAAAAAA", {
    [config.airtable.fields.notes]: "migrated"
  });
  assert.equal(result.fields.Notes, "migrated");
  assert.deepEqual(JSON.parse(database.calls[0].values[2]), { Notes: "migrated" });
  await assert.rejects(
    store.updateRecord("recAAAAAAAAAAAAAA", { fldUnknownField000: "bad" }),
    /Unknown Airtable field ID/
  );
});

test("Postgres data store can update a non-default table", async () => {
  const database = fakeDatabase();
  const store = client(database);
  const result = await store.updateRecordInTable(config.airtable.emailThreadsTableId, "recEEEEEEEEEEEEEE", {
    "Reply Status": "queued"
  });
  assert.equal(result.fields["Reply Status"], "queued");
  assert.equal(database.calls[0].values[1], config.airtable.emailThreadsTableId);
});

test("Postgres data store supports the first-sketch queue filter and ordering", async () => {
  const database = fakeDatabase();
  const store = client(database);
  const records = await store.listRecords(config.airtable.tableId, {
    filterByFormula: "AND({Business Name}!=\"\",{Draft Site URL}=\"\",IS_AFTER(CREATED_TIME(),'2026-09-30T00:00:00.000Z'))",
    maxRecords: 20,
    sort: [{ field: "Created At", direction: "asc" }]
  });
  assert.deepEqual(records.map((record) => record.id), ["recCCCCCCCCCCCCCC", "recAAAAAAAAAAAAAA"]);
  await assert.rejects(
    store.listRecords(config.airtable.tableId, { filterByFormula: "TRUE()" }),
    /Unsupported data-store filter formula/
  );
});

test("Postgres data store creates Airtable-compatible record IDs", async () => {
  const database = fakeDatabase();
  const store = client(database);
  const created = await store.createRecord(config.airtable.rawOutscraperTableId, {
    [config.airtable.rawOutscraperFields.businessName]: "New business"
  });
  assert.match(created.id, /^rec[a-zA-Z0-9]{14}$/);
  assert.equal(created.fields["Business Name"], "New business");
});

test("Postgres data store can ignore identity conflicts for idempotent ingestion", async () => {
  const database = fakeDatabase();
  const store = client(database);
  await store.createRecords(config.airtable.rawOutscraperTableId, [{ "Place ID": "overture-1" }], {
    skipConflicts: true
  });
  assert.match(database.calls[0].text, /ON CONFLICT DO NOTHING/);
});

test("Postgres data store health check reaches the records table", async () => {
  const database = fakeDatabase();
  const store = client(database);
  assert.deepEqual(await store.healthCheck(), { reachable: true });
  assert.match(database.calls[0].text, /COUNT\(\*\).*sitesnap_records/);
});

test("Postgres data store exposes live table counts and paginated record browsing", async () => {
  const calls = [];
  const store = createPostgresDataClient({
    defaultTableId: config.airtable.tableId,
    fieldNamesByTable: airtableFieldNamesByTable,
    queryImpl: async (text, values) => {
      calls.push({ text, values });
      if (/FROM sitesnap_tables t/.test(text)) return [{
        id: "tblHistory", name: "Businesses", record_count: "38", imported_count: "38",
        live_count: "0", field_count: 12, source_exported_at: "2026-11-20T00:00:00Z",
        last_record_update: "2026-11-20T00:00:00Z"
      }];
      if (/SELECT COUNT\(\*\)::bigint AS total/.test(text)) return [{ total: "1" }];
      if (/ORDER BY created_at DESC/.test(text)) return [{
        id: "recDashboardRecord", fields: { "Business Name": "Dashboard Co" }, created_at: "2026-11-24T00:00:00Z"
      }];
      throw new Error(`Unexpected query: ${text}`);
    }
  });
  const tables = await store.listTables();
  assert.deepEqual(tables[0], {
    id: "tblHistory", name: "Businesses", recordCount: 38, importedCount: 38,
    liveCount: 0, fieldCount: 12, sourceExportedAt: "2026-11-20T00:00:00.000Z",
    lastRecordUpdate: "2026-11-20T00:00:00.000Z"
  });
  const page = await store.browseRecords("tblHistory", { limit: 20, offset: 0, search: "Dashboard" });
  assert.equal(page.total, 1);
  assert.equal(page.records[0].fields["Business Name"], "Dashboard Co");
  assert.deepEqual(calls[1].values, ["tblHistory", "%Dashboard%"]);
});

test("Postgres dashboard snapshot returns aggregates and only recent projected rows", async () => {
  const store = createPostgresDataClient({
    defaultTableId: config.airtable.tableId,
    fieldNamesByTable: airtableFieldNamesByTable,
    queryImpl: async (text, values) => {
      if (/AS leads,/.test(text)) return [{
        leads: "5961", candidates: "12", emails_found: "9", emails_not_found: "3",
        approved: "4", rejected: "2", pending_verification: "5",
        website_quality_eligible: "6", website_quality_rejected: "1", website_quality_pending: "2",
        website_quality_ai_cost: "0.001234", sources: { overture: 12 },
        lead_decisions: { pending_verification: 5 }, lead_statuses: { candidate: 12 },
        enrichment: { found: 9 }, verification: { GOOD: 4 }, website_quality: { eligible: 6 },
        leads_by_day: [{ date: "2026-12-01", count: 2 }]
      }];
      if (/AS queued,/.test(text)) return [{
        queued: "3", statuses: { queued: 3 }, emails_by_day: [{ date: "2026-12-01", count: 1 }]
      }];
      if (/AS jobs,/.test(text)) return [{ jobs: "93", sketches: "8", statuses: { complete: 8 } }];
      if (/ORDER BY created_at DESC/.test(text)) {
        const fields = values[0] === config.airtable.rawOutscraperTableId
          ? { "Business Name": "Recent lead" }
          : values[0] === config.airtable.emailThreadsTableId
            ? { "Business Name": "Recent email" }
            : { "Business Name": "Recent job" };
        return [{ id: `recent-${values[0]}`, created_at: "2026-12-01T10:00:00Z", fields }];
      }
      throw new Error(`Unexpected query: ${text}`);
    }
  });
  const snapshot = await store.dashboardSnapshot({
    rawTableId: config.airtable.rawOutscraperTableId,
    threadTableId: config.airtable.emailThreadsTableId,
    jobTableId: config.airtable.tableId
  });
  assert.equal(snapshot.summary.leads, 5961);
  assert.equal(snapshot.summary.queuedInInstantly, 3);
  assert.equal(snapshot.summary.sketches, 8);
  assert.deepEqual(snapshot.breakdowns.sources, { overture: 12 });
  assert.equal(snapshot.recent.leads.length, 1);
  assert.equal(snapshot.activity.leadsByDay[0].count, 2);
});

test("Postgres data store deletes only explicit record IDs from one table", async () => {
  const calls = [];
  const store = createPostgresDataClient({
    defaultTableId: config.airtable.tableId,
    fieldNamesByTable: airtableFieldNamesByTable,
    queryImpl: async (text, values) => {
      calls.push({ text, values });
      return values[1].map((id) => ({ id }));
    }
  });
  const deleted = await store.deleteRecordsFromTable("tblRaw", ["recOne", "recTwo", "recOne"]);
  assert.deepEqual(deleted, ["recOne", "recTwo"]);
  assert.match(calls[0].text, /DELETE FROM sitesnap_records/);
  assert.deepEqual(calls[0].values, ["tblRaw", ["recOne", "recTwo"]]);
});

test("Postgres data store installs the Overture uniqueness and status rules idempotently", async () => {
  const calls = [];
  const store = createPostgresDataClient({
    defaultTableId: config.airtable.tableId,
    fieldNamesByTable: airtableFieldNamesByTable,
    queryImpl: async (text, values) => {
      calls.push({ text, values });
      if (/HAVING COUNT\(\*\)>1/.test(text)) return [];
      return [];
    }
  });
  const result = await store.ensureLeadSchema(config.airtable.rawOutscraperTableId);
  assert.equal(result.statusConstraint, true);
  assert.equal(result.uniqueDedupKeys, true);
  assert.equal(calls.filter((call) => /CREATE UNIQUE INDEX IF NOT EXISTS/.test(call.text)).length, 3);
  assert.match(calls.at(-1).text, /VALIDATE CONSTRAINT/);
});

