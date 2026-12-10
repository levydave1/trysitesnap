import { randomBytes } from "node:crypto";
import { neon } from "@neondatabase/serverless";

function resultRows(result) {
  if (Array.isArray(result)) return result;
  return Array.isArray(result?.rows) ? result.rows : [];
}

function recordNotFound(recordId) {
  const error = new Error(`Record ${recordId} was not found`);
  error.code = "RECORD_NOT_FOUND";
  error.status = 404;
  return error;
}

function recordId() {
  return `rec${randomBytes(7).toString("hex")}`;
}

function asFields(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return {};
}

function isoTime(value) {
  if (!value) return "";
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : String(value);
}

function rowRecord(row) {
  return {
    id: row.id,
    createdTime: isoTime(row.created_at),
    fields: asFields(row.fields)
  };
}

function jsonObject(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return {};
}

function jsonArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return [];
}

function fieldMaps(fieldNamesByTable, tableId) {
  const idToName = fieldNamesByTable[tableId] || {};
  return {
    idToName,
    nameToId: Object.fromEntries(Object.entries(idToName).map(([id, name]) => [name, id]))
  };
}

function canonicalFieldName(fieldNamesByTable, tableId, key) {
  const name = fieldNamesByTable[tableId]?.[key];
  if (name) return name;
  if (String(key).startsWith("fld")) {
    throw new Error(`Unknown Airtable field ID ${key} for table ${tableId}`);
  }
  return key;
}

function canonicalFields(fieldNamesByTable, tableId, fields) {
  return Object.fromEntries(Object.entries(fields || {}).map(([key, value]) => [
    canonicalFieldName(fieldNamesByTable, tableId, key),
    value
  ]));
}

function projectRecord(record, options, fieldNamesByTable, tableId) {
  const requested = options.fields || [];
  if (!requested.length && !options.returnFieldsByFieldId) return record;
  const { idToName, nameToId } = fieldMaps(fieldNamesByTable, tableId);
  const names = requested.length
    ? requested.map((field) => idToName[field] || field)
    : Object.keys(record.fields);
  const fields = {};
  for (const name of names) {
    if (!(name in record.fields)) continue;
    const key = options.returnFieldsByFieldId ? (nameToId[name] || name) : name;
    fields[key] = record.fields[name];
  }
  return { ...record, fields };
}

function filterRecords(records, formula) {
  if (!formula) return records;
  const firstSketch = formula.match(
    /^AND\(\{Business Name\}!="",\{Draft Site URL\}="",IS_AFTER\(CREATED_TIME\(\),'([^']+)'\)\)$/
  );
  if (!firstSketch) throw new Error(`Unsupported data-store filter formula: ${formula}`);
  const cutover = Date.parse(firstSketch[1]);
  if (!Number.isFinite(cutover)) throw new Error("Invalid first-sketch cutover time");
  return records.filter((record) =>
    String(record.fields["Business Name"] || "").trim()
    && !String(record.fields["Draft Site URL"] || "").trim()
    && Date.parse(record.createdTime) > cutover
  );
}

function sortRecords(records, sorts = []) {
  if (!sorts.length) return records;
  return [...records].sort((left, right) => {
    for (const sort of sorts) {
      const direction = String(sort.direction || "asc").toLowerCase() === "desc" ? -1 : 1;
      const field = sort.field;
      const leftValue = field === "Created At"
        ? (left.fields[field] || left.createdTime)
        : left.fields[field];
      const rightValue = field === "Created At"
        ? (right.fields[field] || right.createdTime)
        : right.fields[field];
      const compared = String(leftValue ?? "").localeCompare(String(rightValue ?? ""));
      if (compared) return compared * direction;
    }
    return left.id.localeCompare(right.id);
  });
}

export function createPostgresDataClient({
  databaseUrl,
  defaultTableId,
  fieldNamesByTable = {},
  queryImpl
}) {
  if (!queryImpl && !databaseUrl) throw new Error("DATABASE_URL is not configured");
  const sql = queryImpl ? null : neon(databaseUrl);
  const query = queryImpl || ((text, values = []) => sql.query(text, values));

  async function getRecordFromTable(tableId, id) {
    const rows = resultRows(await query(
      "SELECT id, fields, created_at FROM sitesnap_records WHERE id=$1 AND table_id=$2 LIMIT 1",
      [id, tableId]
    ));
    if (!rows.length) throw recordNotFound(id);
    return rowRecord(rows[0]);
  }

  async function listRecords(tableId, options = {}) {
    const requestedNames = (options.fields || []).map((field) =>
      canonicalFieldName(fieldNamesByTable, tableId, field)
    );
    const databaseLimit = options.maxRecords && !options.filterByFormula && !(options.sort || []).length
      ? Math.max(0, Number(options.maxRecords) || 0)
      : null;
    const limitSql = databaseLimit === null ? "" : " LIMIT $3";
    const rows = requestedNames.length
      ? resultRows(await query(
          `SELECT id, created_at,
            COALESCE((
              SELECT jsonb_object_agg(entry.key, entry.value)
              FROM jsonb_each(fields) AS entry
              WHERE entry.key IN (SELECT jsonb_array_elements_text($2::jsonb))
            ), '{}'::jsonb) AS fields
          FROM sitesnap_records
          WHERE table_id=$1
          ORDER BY created_at ASC, id ASC${limitSql}`,
          databaseLimit === null
            ? [tableId, JSON.stringify(requestedNames)]
            : [tableId, JSON.stringify(requestedNames), databaseLimit]
        ))
      : resultRows(await query(
          `SELECT id, fields, created_at FROM sitesnap_records WHERE table_id=$1 ORDER BY created_at ASC, id ASC${databaseLimit === null ? "" : " LIMIT $2"}`,
          databaseLimit === null ? [tableId] : [tableId, databaseLimit]
        ));
    let records = rows.map(rowRecord);
    records = filterRecords(records, options.filterByFormula);
    records = sortRecords(records, options.sort);
    if (options.maxRecords) records = records.slice(0, Math.max(0, Number(options.maxRecords) || 0));
    return records.map((record) => projectRecord(record, options, fieldNamesByTable, tableId));
  }

  async function listRecordsByIds(tableId, recordIds, options = {}) {
    const ids = [...new Set((recordIds || []).map((id) => String(id || "").trim()).filter(Boolean))];
    if (!ids.length) return [];
    if (ids.length > 1000) throw new Error("Data-store ID lookup is limited to 1000 records");
    const requestedNames = (options.fields || []).map((field) =>
      canonicalFieldName(fieldNamesByTable, tableId, field)
    );
    const rows = requestedNames.length
      ? resultRows(await query(
          `SELECT id, created_at,
            COALESCE((
              SELECT jsonb_object_agg(entry.key, entry.value)
              FROM jsonb_each(fields) AS entry
              WHERE entry.key IN (SELECT jsonb_array_elements_text($3::jsonb))
            ), '{}'::jsonb) AS fields
           FROM sitesnap_records
           WHERE table_id=$1 AND id=ANY($2::text[])
           ORDER BY created_at ASC, id ASC`,
          [tableId, ids, JSON.stringify(requestedNames)]
        ))
      : resultRows(await query(
          `SELECT id, fields, created_at
           FROM sitesnap_records
           WHERE table_id=$1 AND id=ANY($2::text[])
           ORDER BY created_at ASC, id ASC`,
          [tableId, ids]
        ));
    return rows.map(rowRecord).map((record) => projectRecord(record, options, fieldNamesByTable, tableId));
  }

  async function nextFirstSketchQueueRecord(tableId, options = {}) {
    const requestedNames = (options.fields || []).map((field) =>
      canonicalFieldName(fieldNamesByTable, tableId, field)
    );
    const cutoverAt = isoTime(options.cutoverAt);
    if (!cutoverAt) throw new Error("First-sketch cutover time is required");
    const terminalStatuses = (options.terminalStatuses || ["sent", "rejected", "disqualified", "blocked"])
      .map((status) => String(status || "").trim().toLowerCase())
      .filter(Boolean);
    const rows = resultRows(await query(
      `SELECT id, created_at,
        COALESCE((
          SELECT jsonb_object_agg(entry.key, entry.value)
          FROM jsonb_each(fields) AS entry
          WHERE entry.key IN (SELECT jsonb_array_elements_text($2::jsonb))
        ), '{}'::jsonb) AS fields
       FROM sitesnap_records
       WHERE table_id=$1
         AND created_at>$3::timestamptz
         AND COALESCE(fields->>'Business ID','') ~* '^rec[a-z0-9]{10,40}$'
         AND LOWER(COALESCE(fields->>'Sketch Delivery Status',''))<>ALL($4::text[])
         AND ($5::text IS NULL OR id=$5)
         AND (fields->>'_sketch_lease_until' IS NULL OR (fields->>'_sketch_lease_until')::timestamptz<=now())
       ORDER BY created_at ASC, id ASC
       LIMIT 1`,
      [tableId, JSON.stringify(requestedNames), cutoverAt, terminalStatuses, options.recordId || null]
    ));
    return rows.length ? projectRecord(rowRecord(rows[0]), options, fieldNamesByTable, tableId) : null;
  }

  async function claimFirstSketchQueueRecord(tableId, id, { terminalStatuses, trigger }) {
    const token = randomBytes(16).toString("hex");
    const rows = resultRows(await query(
      `UPDATE sitesnap_records
       SET fields=fields || jsonb_build_object(
         '_sketch_lease_token', $3::text,
         '_sketch_lease_until', now() + interval '6 minutes',
         'Sketch Queue Started At', now(),
         'Sketch Queue Trigger', $5::text)
       WHERE table_id=$1 AND id=$2
         AND LOWER(COALESCE(fields->>'Sketch Delivery Status',''))<>ALL($4::text[])
         AND (fields->>'_sketch_lease_until' IS NULL OR (fields->>'_sketch_lease_until')::timestamptz<=now())
       RETURNING id`,
      [tableId, id, token, terminalStatuses, trigger]
    ));
    return rows.length ? token : null;
  }

  async function releaseFirstSketchQueueRecord(tableId, id, token) {
    await query(
      `UPDATE sitesnap_records
       SET fields=fields - '_sketch_lease_token' - '_sketch_lease_until'
       WHERE table_id=$1 AND id=$2 AND fields->>'_sketch_lease_token'=$3`,
      [tableId, id, token]
    );
  }

  async function coldOutreachSnapshot({ rawTableId, threadTableId, rawFields = [], threadFields = [], queuedSince }) {
    const rawNames = rawFields.map((field) => canonicalFieldName(fieldNamesByTable, rawTableId, field));
    const threadNames = threadFields.map((field) => canonicalFieldName(fieldNamesByTable, threadTableId, field));
    const since = isoTime(queuedSince || new Date(Date.now() - 2 * 86_400_000));
    const [rawRows, threadRows] = await Promise.all([
      query(
        `SELECT raw.id, raw.created_at,
          COALESCE((
            SELECT jsonb_object_agg(entry.key, entry.value)
            FROM jsonb_each(raw.fields) AS entry
            WHERE entry.key IN (SELECT jsonb_array_elements_text($3::jsonb))
          ), '{}'::jsonb) AS fields
         FROM sitesnap_records AS raw
         WHERE raw.table_id=$1
           AND LOWER(COALESCE(raw.fields->>'Source System',''))=ANY($2::text[])
           AND COALESCE(raw.fields->>'Email','')<>''
           AND LOWER(COALESCE(raw.fields->>'Cold Outreach Queue',''))<>ALL($4::text[])
           AND LOWER(COALESCE(raw.fields->>'Lead Decision',''))<>ALL($5::text[])
           AND LOWER(COALESCE(raw.fields->>'Email Status',''))<>ALL($5::text[])
           AND NOT EXISTS (
             SELECT 1 FROM sitesnap_records AS thread
             WHERE thread.table_id=$6
               AND LOWER(COALESCE(thread.fields->>'Reply Status',''))=ANY($7::text[])
               AND (
                 LOWER(COALESCE(thread.fields->>'To Email',''))=LOWER(COALESCE(raw.fields->>'Email',''))
                 OR COALESCE(thread.fields->>'Business ID','')=raw.id
                 OR POSITION('"' || raw.id || '"' IN COALESCE(thread.fields->>'Business ID',''))>0
               )
           )
         ORDER BY raw.created_at ASC, raw.id ASC`,
        [
          rawTableId,
          ["outscraper", "overture"],
          JSON.stringify(rawNames),
          ["queued_in_instantly", "duplicate_blocked", "rejected_verification", "missing_email"],
          ["rejected", "invalid"],
          threadTableId,
          ["queued", "sent", "delivered", "replied"]
        ]
      ),
      query(
        `SELECT id, created_at,
          COALESCE((
            SELECT jsonb_object_agg(entry.key, entry.value)
            FROM jsonb_each(fields) AS entry
            WHERE entry.key IN (SELECT jsonb_array_elements_text($2::jsonb))
          ), '{}'::jsonb) AS fields
         FROM sitesnap_records
         WHERE table_id=$1
           AND (
             LOWER(COALESCE(fields->>'Reply Status',''))='draft'
             OR (
               LOWER(COALESCE(fields->>'Reply Status',''))=ANY($3::text[])
               AND COALESCE(fields->>'Queued At','')>=$4
             )
           )
         ORDER BY created_at ASC, id ASC`,
        [threadTableId, JSON.stringify(threadNames), ["queued", "sent", "delivered", "replied"], since]
      )
    ]);
    return {
      rawRecords: resultRows(rawRows).map(rowRecord),
      threadRecords: resultRows(threadRows).map(rowRecord),
      rawTableId,
      threadTableId
    };
  }

  async function enrichmentSnapshot(tableId, options = {}) {
    const requestedNames = (options.fields || []).map((field) =>
      canonicalFieldName(fieldNamesByTable, tableId, field)
    );
    const limit = Math.max(1, Math.min(25, Number(options.limit) || 15));
    const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 86_400_000).toISOString();
    const oneDayAgo = new Date(now.getTime() - 86_400_000).toISOString();
    const [candidateRows, ownerRows] = await Promise.all([
      query(
        `SELECT id, created_at,
          COALESCE((
            SELECT jsonb_object_agg(entry.key, entry.value)
            FROM jsonb_each(fields) AS entry
            WHERE entry.key IN (SELECT jsonb_array_elements_text($2::jsonb))
          ), '{}'::jsonb) AS fields
         FROM sitesnap_records
         WHERE table_id=$1
           AND LOWER(COALESCE(fields->>'Source System',''))='overture'
           AND (
             LOWER(COALESCE(fields->>'Lead Status',''))='candidate'
             OR LOWER(COALESCE(fields->>'Lead Decision',''))='pending_enrichment'
           )
           AND NOT (
             LOWER(COALESCE(fields->>'Email Enrichment Status',''))=ANY($3::text[])
             AND COALESCE(fields->>'Email Enrichment Checked At','')>=$4
           )
           AND NOT (
             LOWER(COALESCE(fields->>'Email Enrichment Status',''))='error'
             AND COALESCE(fields->>'Email Enrichment Checked At','')>=$5
           )
         ORDER BY created_at ASC, id ASC
         LIMIT $6`,
        [tableId, JSON.stringify(requestedNames), ["found", "not_found", "duplicate_email"], thirtyDaysAgo, oneDayAgo, limit]
      ),
      query(
        `SELECT id, LOWER(fields->>'Email') AS email
         FROM sitesnap_records
         WHERE table_id=$1 AND COALESCE(fields->>'Email','')<>''`,
        [tableId]
      )
    ]);
    return {
      records: resultRows(candidateRows).map(rowRecord),
      emailOwners: resultRows(ownerRows).map((row) => ({ id: row.id, email: String(row.email || "").trim().toLowerCase() }))
    };
  }

  async function verificationSnapshot(tableId, options = {}) {
    const requestedNames = (options.fields || []).map((field) =>
      canonicalFieldName(fieldNamesByTable, tableId, field)
    );
    const limit = Math.max(1, Math.min(100, Number(options.limit) || 25));
    const sourceSystems = (options.sourceSystems || ["overture"])
      .map((source) => String(source || "").trim().toLowerCase())
      .filter(Boolean);
    const [candidateRows, ownerRows] = await Promise.all([
      query(
        `SELECT id, created_at,
          COALESCE((
            SELECT jsonb_object_agg(entry.key, entry.value)
            FROM jsonb_each(fields) AS entry
            WHERE entry.key IN (SELECT jsonb_array_elements_text($2::jsonb))
          ), '{}'::jsonb) AS fields
         FROM sitesnap_records
         WHERE table_id=$1
           AND LOWER(COALESCE(fields->>'Source System',''))=ANY($3::text[])
           AND LOWER(COALESCE(fields->>'Lead Decision',''))='pending_verification'
           AND LOWER(COALESCE(fields->>'Website Quality Decision',''))=ANY($4::text[])
         ORDER BY created_at ASC, id ASC
         LIMIT $5`,
        [tableId, JSON.stringify(requestedNames), sourceSystems, ["eligible", "profile_only_eligible"], limit]
      ),
      query(
        `SELECT id, LOWER(fields->>'Email') AS email
         FROM sitesnap_records
         WHERE table_id=$1 AND COALESCE(fields->>'Email','')<>''`,
        [tableId]
      )
    ]);
    return {
      records: resultRows(candidateRows).map(rowRecord),
      emailOwners: resultRows(ownerRows).map((row) => ({ id: row.id, email: String(row.email || "").trim().toLowerCase() }))
    };
  }

  async function recentProjected(tableId, fields, limit) {
    const requestedNames = fields.map((field) => canonicalFieldName(fieldNamesByTable, tableId, field));
    return resultRows(await query(
      `SELECT id, created_at,
        COALESCE((
          SELECT jsonb_object_agg(entry.key, entry.value)
          FROM jsonb_each(fields) AS entry
          WHERE entry.key IN (SELECT jsonb_array_elements_text($2::jsonb))
        ), '{}'::jsonb) AS fields
       FROM sitesnap_records
       WHERE table_id=$1
       ORDER BY created_at DESC, id DESC
       LIMIT $3`,
      [tableId, JSON.stringify(requestedNames), limit]
    )).map(rowRecord);
  }

  async function dashboardSnapshot({ rawTableId, threadTableId, jobTableId }) {
    const rawFields = [
      "Business Name", "Email", "Website", "Category", "City", "State", "State Code",
      "Source System", "Source Run Name", "Lead Score", "Lead Status", "Lead Decision", "Lead Decision Reason", "Lead Rejection Reason",
      "Email Validation Status", "Email Status", "Email Eligible", "Email Enrichment Status", "Email Source URL", "Email Source Type",
      "Website Quality Status", "Website Quality Decision", "Website Quality Reason", "Website Quality AI Cost USD"
    ];
    const threadFields = ["Business ID", "Business Name", "To Email", "Subject", "Reply Status", "Queued At", "Sent At"];
    const jobFields = ["Business Name", "Customer Email", "Generation Status", "Draft Site URL", "Generated Site URL", "final domain", "Error Log", "Notes"];
    const rawSummaryQuery = query(
      `WITH base AS MATERIALIZED (
         SELECT created_at, fields FROM sitesnap_records WHERE table_id=$1
       )
       SELECT
         COUNT(*)::bigint AS leads,
         COUNT(*) FILTER (WHERE LOWER(COALESCE(fields->>'Lead Status',''))='candidate')::bigint AS candidates,
         COUNT(*) FILTER (WHERE LOWER(COALESCE(fields->>'Email Enrichment Status',''))='found')::bigint AS emails_found,
         COUNT(*) FILTER (WHERE LOWER(COALESCE(fields->>'Email Enrichment Status',''))='not_found')::bigint AS emails_not_found,
         COUNT(*) FILTER (WHERE LOWER(COALESCE(fields->>'Lead Decision',''))='approved')::bigint AS approved,
         COUNT(*) FILTER (WHERE LOWER(COALESCE(fields->>'Lead Decision',''))='rejected')::bigint AS rejected,
         COUNT(*) FILTER (
           WHERE LOWER(COALESCE(fields->>'Lead Decision',''))='pending_verification'
             AND (LOWER(COALESCE(fields->>'Source System','')) NOT IN ('overture','outscraper')
               OR LOWER(COALESCE(fields->>'Website Quality Decision','')) IN ('eligible','profile_only_eligible'))
         )::bigint AS pending_verification,
         COUNT(*) FILTER (WHERE LOWER(COALESCE(fields->>'Website Quality Decision','')) IN ('eligible','profile_only_eligible'))::bigint AS website_quality_eligible,
         COUNT(*) FILTER (WHERE LOWER(COALESCE(fields->>'Website Quality Decision',''))='rejected')::bigint AS website_quality_rejected,
         COUNT(*) FILTER (
           WHERE LOWER(COALESCE(fields->>'Source System',''))='overture'
             AND LOWER(COALESCE(fields->>'Lead Decision',''))='pending_verification'
             AND COALESCE(fields->>'Website Quality Decision','')=''
         )::bigint AS website_quality_pending,
         COALESCE(SUM(CASE WHEN COALESCE(fields->>'Website Quality AI Cost USD','') ~ '^-?[0-9]+(\\.[0-9]+)?$'
           THEN (fields->>'Website Quality AI Cost USD')::numeric ELSE 0 END),0)::text AS website_quality_ai_cost,
         (SELECT COALESCE(jsonb_object_agg(label,total),'{}'::jsonb) FROM (
           SELECT COALESCE(NULLIF(fields->>'Source System',''),'Unknown') label, COUNT(*)::int total FROM base GROUP BY 1
         ) counts) AS sources,
         (SELECT COALESCE(jsonb_object_agg(label,total),'{}'::jsonb) FROM (
           SELECT COALESCE(NULLIF(fields->>'Lead Decision',''),'Unknown') label, COUNT(*)::int total FROM base GROUP BY 1
         ) counts) AS lead_decisions,
         (SELECT COALESCE(jsonb_object_agg(label,total),'{}'::jsonb) FROM (
           SELECT COALESCE(NULLIF(fields->>'Lead Status',''),'Unknown') label, COUNT(*)::int total FROM base GROUP BY 1
         ) counts) AS lead_statuses,
         (SELECT COALESCE(jsonb_object_agg(label,total),'{}'::jsonb) FROM (
           SELECT COALESCE(NULLIF(fields->>'Email Enrichment Status',''),'Unknown') label, COUNT(*)::int total FROM base GROUP BY 1
         ) counts) AS enrichment,
         (SELECT COALESCE(jsonb_object_agg(label,total),'{}'::jsonb) FROM (
           SELECT COALESCE(NULLIF(fields->>'Email Validation Status',''),'Unknown') label, COUNT(*)::int total FROM base GROUP BY 1
         ) counts) AS verification,
         (SELECT COALESCE(jsonb_object_agg(label,total),'{}'::jsonb) FROM (
           SELECT COALESCE(NULLIF(fields->>'Website Quality Decision',''),'Unknown') label, COUNT(*)::int total FROM base GROUP BY 1
         ) counts) AS website_quality,
         (SELECT COALESCE(jsonb_agg(jsonb_build_object('date',day_key,'count',total) ORDER BY day_key),'[]'::jsonb) FROM (
           SELECT TO_CHAR(days.day,'YYYY-MM-DD') day_key, COUNT(base.created_at)::int total
           FROM (SELECT ((CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date - value) AS day FROM generate_series(13,0,-1) AS offsets(value)) days
           LEFT JOIN base ON (base.created_at AT TIME ZONE 'UTC')::date=days.day
           GROUP BY days.day
         ) daily) AS leads_by_day
       FROM base`,
      [rawTableId]
    );
    const threadSummaryQuery = query(
      `WITH base AS MATERIALIZED (
         SELECT created_at, fields FROM sitesnap_records WHERE table_id=$1
       )
       SELECT
         COUNT(*) FILTER (WHERE LOWER(COALESCE(fields->>'Reply Status','')) IN ('queued','sent','delivered','replied'))::bigint AS queued,
         (SELECT COALESCE(jsonb_object_agg(label,total),'{}'::jsonb) FROM (
           SELECT COALESCE(NULLIF(fields->>'Reply Status',''),'Unknown') label, COUNT(*)::int total FROM base GROUP BY 1
         ) counts) AS statuses,
         (SELECT COALESCE(jsonb_agg(jsonb_build_object('date',day_key,'count',total) ORDER BY day_key),'[]'::jsonb) FROM (
           SELECT TO_CHAR(days.day,'YYYY-MM-DD') day_key, COUNT(base.created_at)::int total
           FROM (SELECT ((CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date - value) AS day FROM generate_series(13,0,-1) AS offsets(value)) days
           LEFT JOIN base ON (base.created_at AT TIME ZONE 'UTC')::date=days.day
           GROUP BY days.day
         ) daily) AS emails_by_day
       FROM base`,
      [threadTableId]
    );
    const jobSummaryQuery = query(
      `WITH base AS MATERIALIZED (
         SELECT fields FROM sitesnap_records WHERE table_id=$1
       )
       SELECT
         COUNT(*)::bigint AS jobs,
         COUNT(*) FILTER (WHERE COALESCE(fields->>'Draft Site URL','')<>'' OR COALESCE(fields->>'Generated Site URL','')<>'')::bigint AS sketches,
         (SELECT COALESCE(jsonb_object_agg(label,total),'{}'::jsonb) FROM (
           SELECT COALESCE(NULLIF(fields->>'Generation Status',''),'Unknown') label, COUNT(*)::int total FROM base GROUP BY 1
         ) counts) AS statuses
       FROM base`,
      [jobTableId]
    );
    const [rawRows, threadRows, jobRows, rawRecent, threadRecent, jobRecent] = await Promise.all([
      rawSummaryQuery,
      threadSummaryQuery,
      jobSummaryQuery,
      recentProjected(rawTableId, rawFields, 30),
      recentProjected(threadTableId, threadFields, 20),
      recentProjected(jobTableId, jobFields, 20)
    ]);
    const raw = resultRows(rawRows)[0] || {};
    const thread = resultRows(threadRows)[0] || {};
    const job = resultRows(jobRows)[0] || {};
    return {
      summary: {
        leads: Number(raw.leads) || 0,
        candidates: Number(raw.candidates) || 0,
        emailsFound: Number(raw.emails_found) || 0,
        emailsNotFound: Number(raw.emails_not_found) || 0,
        websiteQualityEligible: Number(raw.website_quality_eligible) || 0,
        websiteQualityRejected: Number(raw.website_quality_rejected) || 0,
        websiteQualityPending: Number(raw.website_quality_pending) || 0,
        websiteQualityAiCostUsd: Number(Number(raw.website_quality_ai_cost || 0).toFixed(6)),
        pendingVerification: Number(raw.pending_verification) || 0,
        approved: Number(raw.approved) || 0,
        rejected: Number(raw.rejected) || 0,
        queuedInInstantly: Number(thread.queued) || 0,
        generationJobs: Number(job.jobs) || 0,
        sketches: Number(job.sketches) || 0
      },
      breakdowns: {
        sources: jsonObject(raw.sources),
        leadDecisions: jsonObject(raw.lead_decisions),
        leadStatuses: jsonObject(raw.lead_statuses),
        enrichment: jsonObject(raw.enrichment),
        verification: jsonObject(raw.verification),
        websiteQuality: jsonObject(raw.website_quality),
        emailThreads: jsonObject(thread.statuses),
        generation: jsonObject(job.statuses)
      },
      activity: {
        leadsByDay: jsonArray(raw.leads_by_day),
        emailsByDay: jsonArray(thread.emails_by_day)
      },
      recent: { leads: rawRecent, emailThreads: threadRecent, generationJobs: jobRecent }
    };
  }

  async function listTables() {
    return resultRows(await query(
      `SELECT t.id, t.name, COUNT(r.id)::bigint AS record_count,
              COUNT(r.id) FILTER (WHERE r.source_hash IS NOT NULL)::bigint AS imported_count,
              COUNT(r.id) FILTER (WHERE r.source_hash IS NULL)::bigint AS live_count,
              t.field_count, t.source_exported_at, MAX(r.updated_at) AS last_record_update
       FROM sitesnap_tables t
       LEFT JOIN sitesnap_records r ON r.table_id=t.id
       GROUP BY t.id, t.name, t.field_count, t.source_exported_at
       ORDER BY t.name ASC`,
      []
    )).map((row) => ({
      id: row.id,
      name: row.name,
      recordCount: Number(row.record_count) || 0,
      importedCount: Number(row.imported_count) || 0,
      liveCount: Number(row.live_count) || 0,
      fieldCount: Number(row.field_count) || 0,
      sourceExportedAt: isoTime(row.source_exported_at),
      lastRecordUpdate: isoTime(row.last_record_update)
    }));
  }

  async function browseRecords(tableId, options = {}) {
    const limit = Math.max(1, Math.min(100, Number(options.limit) || 25));
    const offset = Math.max(0, Number(options.offset) || 0);
    const search = String(options.search || "").trim().slice(0, 120);
    const pattern = search ? `%${search}%` : "";
    const countRows = resultRows(await query(
      `SELECT COUNT(*)::bigint AS total
       FROM sitesnap_records
       WHERE table_id=$1 AND ($2='' OR fields::text ILIKE $2)`,
      [tableId, pattern]
    ));
    const rows = resultRows(await query(
      `SELECT id, fields, created_at
       FROM sitesnap_records
       WHERE table_id=$1 AND ($2='' OR fields::text ILIKE $2)
       ORDER BY created_at DESC, id DESC
       LIMIT $3 OFFSET $4`,
      [tableId, pattern, limit, offset]
    ));
    return {
      total: Number(countRows[0]?.total) || 0,
      limit,
      offset,
      records: rows.map(rowRecord)
    };
  }

  async function updateRecordInTable(tableId, id, fields) {
    const canonical = canonicalFields(fieldNamesByTable, tableId, fields);
    const rows = resultRows(await query(
      `UPDATE sitesnap_records
       SET fields=fields || $3::jsonb, updated_at=NOW(), source_hash=NULL
       WHERE id=$1 AND table_id=$2
       RETURNING id, created_at`,
      [id, tableId, JSON.stringify(canonical)]
    ));
    if (!rows.length) throw recordNotFound(id);
    return rowRecord({ ...rows[0], fields: canonical });
  }

  async function updateRecord(id, fields) {
    return updateRecordInTable(defaultTableId, id, fields);
  }

  async function updateRecordsInTable(tableId, updates) {
    if (!Array.isArray(updates) || !updates.length) return [];
    if (updates.length > 1000) throw new Error("Data-store bulk update is limited to 1000 records");
    const values = [tableId];
    const placeholders = updates.map((update, index) => {
      const offset = 2 + index * 2;
      values.push(
        String(update.id || "").trim(),
        JSON.stringify(canonicalFields(fieldNamesByTable, tableId, update.fields || {}))
      );
      return `($${offset},$${offset + 1}::jsonb)`;
    });
    const rows = resultRows(await query(
      `UPDATE sitesnap_records AS records
       SET fields=records.fields || updates.fields, updated_at=NOW(), source_hash=NULL
       FROM (VALUES ${placeholders.join(",")}) AS updates(id,fields)
       WHERE records.table_id=$1 AND records.id=updates.id
       RETURNING records.id, records.created_at`,
      values
    ));
    const fieldsById = new Map(updates.map((update) => [
      String(update.id || "").trim(),
      canonicalFields(fieldNamesByTable, tableId, update.fields || {})
    ]));
    return rows.map((row) => rowRecord({ ...row, fields: fieldsById.get(row.id) || {} }));
  }

  async function ensureSystemTable(tableId, name) {
    await query(
      `INSERT INTO sitesnap_tables(id,name,record_count,field_count,updated_at)
       VALUES($1,$2,0,0,NOW())
       ON CONFLICT(id) DO UPDATE SET name=EXCLUDED.name, updated_at=NOW()`,
      [tableId, name]
    );
    return { id: tableId, name };
  }

  async function getSetting(tableId, key) {
    const rows = resultRows(await query(
      `SELECT id, fields, created_at
       FROM sitesnap_records
       WHERE table_id=$1 AND fields->>'Setting Key'=$2
       ORDER BY created_at ASC, id ASC
       LIMIT 1`,
      [tableId, key]
    ));
    return rows.length ? rowRecord(rows[0]) : null;
  }

  async function setSetting(tableId, key, fields) {
    const existing = await getSetting(tableId, key);
    const payload = { "Setting Key": key, ...fields };
    if (existing) return updateRecordInTable(tableId, existing.id, payload);
    return (await createRecords(tableId, [payload]))[0];
  }

  async function deleteRecordsFromTable(tableId, recordIds) {
    const ids = [...new Set((recordIds || []).map((id) => String(id || "").trim()).filter(Boolean))];
    if (!ids.length) return [];
    if (ids.length > 1000) throw new Error("Data-store delete is limited to 1000 records");
    const rows = resultRows(await query(
      `DELETE FROM sitesnap_records
       WHERE table_id=$1 AND id=ANY($2::text[])
       RETURNING id`,
      [tableId, ids]
    ));
    return rows.map((row) => row.id);
  }

  async function createRecords(tableId, records, options = {}) {
    if (!Array.isArray(records) || records.length < 1 || records.length > 10) {
      throw new Error("Data-store batch must contain between 1 and 10 records");
    }
    const now = new Date().toISOString();
    const values = [];
    const placeholders = records.map((fields, index) => {
      const offset = index * 4;
      values.push(recordId(), tableId, JSON.stringify(canonicalFields(fieldNamesByTable, tableId, fields)), now);
      return `($${offset + 1},$${offset + 2},$${offset + 3}::jsonb,$${offset + 4}::timestamptz)`;
    });
    const conflictClause = options.skipConflicts ? " ON CONFLICT DO NOTHING" : "";
    const rows = resultRows(await query(
      `INSERT INTO sitesnap_records(id,table_id,fields,created_at)
       VALUES ${placeholders.join(",")}${conflictClause}
       RETURNING id, fields, created_at`,
      values
    ));
    return rows.map(rowRecord);
  }

  async function ensureLeadSchema(tableId) {
    await query(
      `UPDATE sitesnap_records
       SET fields = fields || jsonb_build_object(
         'Lead Status', CASE
           WHEN LOWER(fields->>'Lead Decision')='approved' THEN 'approved'
           WHEN LOWER(fields->>'Lead Decision')='rejected' THEN 'rejected'
           WHEN LOWER(fields->>'Lead Decision')='pending_verification' THEN 'enriched'
           WHEN LOWER(fields->>'Lead Decision')='pending_enrichment' THEN 'candidate'
           ELSE 'candidate'
         END,
         'Lead Status Updated At', COALESCE(NULLIF(fields->>'Lead Status Updated At',''), updated_at::text),
         'Lead Decision Reason', COALESCE(
           NULLIF(fields->>'Lead Decision Reason',''),
           NULLIF(fields->>'Lead Rejection Reason',''),
           UPPER(COALESCE(NULLIF(fields->>'Lead Decision',''), 'IMPORTED'))
         )
       ), updated_at=NOW()
       WHERE table_id=$1
         AND LOWER(fields->>'Source System')='overture'
         AND COALESCE(fields->>'Lead Status','')=''`,
      [tableId]
    );
    const duplicatePlaces = resultRows(await query(
      `SELECT LOWER(fields->>'Place ID') AS value, COUNT(*)::int AS count
       FROM sitesnap_records
       WHERE table_id=$1 AND LOWER(fields->>'Source System')='overture'
         AND COALESCE(fields->>'Place ID','')<>''
       GROUP BY LOWER(fields->>'Place ID') HAVING COUNT(*)>1 LIMIT 20`,
      [tableId]
    ));
    const duplicateDedupKeys = resultRows(await query(
      `SELECT LOWER(fields->>'Dedup Key') AS value, COUNT(*)::int AS count
       FROM sitesnap_records
       WHERE table_id=$1 AND LOWER(fields->>'Source System')='overture'
         AND COALESCE(fields->>'Dedup Key','')<>''
       GROUP BY LOWER(fields->>'Dedup Key') HAVING COUNT(*)>1 LIMIT 20`,
      [tableId]
    ));
    const duplicateEmails = resultRows(await query(
      `SELECT LOWER(fields->>'Email') AS value, COUNT(*)::int AS count
       FROM sitesnap_records
       WHERE table_id=$1 AND LOWER(fields->>'Source System')='overture'
         AND COALESCE(fields->>'Email','')<>''
       GROUP BY LOWER(fields->>'Email') HAVING COUNT(*)>1 LIMIT 20`,
      [tableId]
    ));
    if (duplicatePlaces.length || duplicateDedupKeys.length || duplicateEmails.length) {
      const error = new Error("Overture duplicates must be resolved before adding unique indexes");
      error.code = "OVERTURE_DUPLICATES_BLOCK_SCHEMA";
      error.details = { placeIds: duplicatePlaces, dedupKeys: duplicateDedupKeys, emails: duplicateEmails };
      throw error;
    }
    await query(
      `CREATE UNIQUE INDEX IF NOT EXISTS sitesnap_overture_place_unique_idx
       ON sitesnap_records(table_id,LOWER(fields->>'Place ID'))
       WHERE LOWER(fields->>'Source System')='overture' AND COALESCE(fields->>'Place ID','')<>''`,
      []
    );
    await query(
      `CREATE UNIQUE INDEX IF NOT EXISTS sitesnap_overture_dedup_key_unique_idx
       ON sitesnap_records(table_id,LOWER(fields->>'Dedup Key'))
       WHERE LOWER(fields->>'Source System')='overture' AND COALESCE(fields->>'Dedup Key','')<>''`,
      []
    );
    await query(
      `CREATE UNIQUE INDEX IF NOT EXISTS sitesnap_overture_email_unique_idx
       ON sitesnap_records(table_id,LOWER(fields->>'Email'))
       WHERE LOWER(fields->>'Source System')='overture' AND COALESCE(fields->>'Email','')<>''`,
      []
    );
    await query(
      `DO $$ BEGIN
         ALTER TABLE sitesnap_records ADD CONSTRAINT sitesnap_overture_lead_status_check CHECK (
           LOWER(fields->>'Source System')<>'overture'
           OR LOWER(fields->>'Lead Status') IN ('candidate','enriched','verified','approved','transferred','sent','rejected')
         ) NOT VALID;
       EXCEPTION WHEN duplicate_object THEN NULL;
       END $$`,
      []
    );
    await query("ALTER TABLE sitesnap_records VALIDATE CONSTRAINT sitesnap_overture_lead_status_check", []);
    return {
      tableId,
      uniquePlaceIds: true,
      uniqueDedupKeys: true,
      uniqueOvertureEmails: true,
      statusConstraint: true
    };
  }

  return {
    async healthCheck() {
      await query("SELECT COUNT(*)::bigint AS record_count FROM sitesnap_records");
      return { reachable: true };
    },
    getRecord(id) {
      return getRecordFromTable(defaultTableId, id);
    },
    getRecordFromTable,
    listRecords,
    listRecordsByIds,
    nextFirstSketchQueueRecord,
    claimFirstSketchQueueRecord,
    releaseFirstSketchQueueRecord,
    coldOutreachSnapshot,
    enrichmentSnapshot,
    verificationSnapshot,
    dashboardSnapshot,
    listTables,
    browseRecords,
    updateRecord,
    updateRecordInTable,
    updateRecordsInTable,
    ensureSystemTable,
    getSetting,
    setSetting,
    deleteRecordsFromTable,
    ensureLeadSchema,
    async createRecord(tableId, fields) {
      return (await createRecords(tableId, [fields]))[0];
    },
    createRecords
  };
}

