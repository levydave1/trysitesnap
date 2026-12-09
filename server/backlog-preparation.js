import { deterministicModernEmail, ensureInstantlyLead, generateEmailForLead, leadFromEmailRecord } from "./email-export.js";
import { verifyPendingEmails } from "./millionverifier.js";
import { siteQualityAllowsEmailVerification } from "./site-quality.js";

const CONTACTED_STATUSES = new Set(["queued", "sent", "delivered", "replied"]);
const APPROVED_VERIFICATION = new Set(["GOOD", "OK"]);
const DRAFT_VERSION = "v3-reply-first-2026-11-29";
const BACKLOG_RAW_FIELDS = [
  "First Name", "Last Name", "Full Name", "Business Name", "Website Generator",
  "Website Description", "Category", "City", "Website", "Email",
  "Source System", "Lead Decision", "Lead Status", "Email Status", "Email Eligible",
  "Email Validation Status", "Email Validation Provider", "Email Validation Checked At",
  "Email Catch All", "Email Disposable", "Email Risky", "Email Verification Attempts",
  "Email Verification Last Attempt At", "Website Quality Decision", "Cold Outreach Queue"
];
const BACKLOG_THREAD_FIELDS = [
  "Business ID", "To Email", "Reply Status", "Subject", "Body",
  "Draft Source", "Draft Model Provider", "Draft Prompt Version", "Queued At", "Instantly Lead ID"
];

function text(value) {
  return String(value ?? "").trim();
}

function lower(value) {
  return text(value).toLowerCase();
}

function truthy(value) {
  return ["1", "true", "yes", "y"].includes(lower(value));
}

function linkedIds(value) {
  if (Array.isArray(value)) return value.map(text).filter((item) => item.startsWith("rec"));
  const serialized = text(value);
  if (serialized.startsWith("[")) {
    try {
      const parsed = JSON.parse(serialized);
      return Array.isArray(parsed) ? parsed.map(text).filter((item) => item.startsWith("rec")) : [];
    } catch {
      return [];
    }
  }
  return serialized.startsWith("rec") ? [serialized] : [];
}

function threadIndex(threadRecords) {
  const contactedIds = new Set();
  const contactedEmails = new Set();
  const draftIds = new Set();
  const draftEmails = new Set();
  for (const record of threadRecords || []) {
    const fields = record.fields || {};
    const status = lower(fields["Reply Status"]);
    const ids = linkedIds(fields["Business ID"]);
    const email = lower(fields["To Email"]);
    if (status === "draft" && text(fields["Draft Prompt Version"]) === DRAFT_VERSION) {
      ids.forEach((id) => draftIds.add(id));
      if (email) draftEmails.add(email);
      continue;
    }
    if (!status || CONTACTED_STATUSES.has(status)) {
      ids.forEach((id) => contactedIds.add(id));
      if (email) contactedEmails.add(email);
    }
  }
  return { contactedIds, contactedEmails, draftIds, draftEmails };
}

function wasContacted(record, index) {
  const email = lower(record.fields?.Email);
  return index.contactedIds.has(record.id) || (email && index.contactedEmails.has(email));
}

function isDraftableBacklogSource(record) {
  return ["outscraper", "overture"].includes(lower(record.fields?.["Source System"]));
}

function recentRetry(fields, now, cooldownHours = 24) {
  if (lower(fields["Lead Decision"]) !== "pending_verification") return false;
  const attemptedAt = Date.parse(text(fields["Email Verification Last Attempt At"]));
  return Number.isFinite(attemptedAt) && now.getTime() - attemptedAt < cooldownHours * 3_600_000;
}

function verificationCandidates(rawRecords, threadRecords, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const index = threadIndex(threadRecords);
  const candidates = (rawRecords || []).filter((record) => {
    const fields = record.fields || {};
    if (!isDraftableBacklogSource(record) || wasContacted(record, index) || !lower(fields.Email)) return false;
    if (["approved", "rejected"].includes(lower(fields["Lead Decision"]))) return false;
    if (["verified", "rejected"].includes(lower(fields["Email Status"]))) return false;
    if (!siteQualityAllowsEmailVerification(record)) return false;
    return !recentRetry(fields, now);
  }).sort((left, right) => String(left.createdTime || "").localeCompare(String(right.createdTime || "")) || left.id.localeCompare(right.id));
  const seen = new Set();
  return candidates.filter((record) => {
    const email = lower(record.fields?.Email);
    if (seen.has(email)) return false;
    seen.add(email);
    return true;
  });
}

function safeCurrentVerification(fields, now, maxAgeDays) {
  const status = text(fields["Email Validation Status"]).toUpperCase();
  const checkedAt = Date.parse(text(fields["Email Validation Checked At"]));
  if (!APPROVED_VERIFICATION.has(status) || !text(fields["Email Validation Provider"]) || !Number.isFinite(checkedAt)) return false;
  if (now.getTime() - checkedAt < 0 || now.getTime() - checkedAt > maxAgeDays * 86_400_000) return false;
  return !truthy(fields["Email Catch All"]) && !truthy(fields["Email Disposable"]) && !truthy(fields["Email Risky"]);
}

function draftCandidates(rawRecords, threadRecords, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const maxAgeDays = Math.max(1, Number(options.maxAgeDays) || 30);
  const index = threadIndex(threadRecords);
  return (rawRecords || []).filter((record) => {
    const fields = record.fields || {};
    const email = lower(fields.Email);
    if (!isDraftableBacklogSource(record) || wasContacted(record, index) || !email) return false;
    if (index.draftIds.has(record.id) || index.draftEmails.has(email)) return false;
    if (lower(fields["Lead Decision"]) !== "approved" || lower(fields["Email Eligible"]) !== "yes") return false;
    if (!siteQualityAllowsEmailVerification(record)) return false;
    return safeCurrentVerification(fields, now, maxAgeDays);
  }).sort((left, right) => String(left.createdTime || "").localeCompare(String(right.createdTime || "")) || left.id.localeCompare(right.id));
}

async function loadRecords(dependencies, options = {}) {
  const rawTableId = dependencies.config.airtable.rawOutscraperTableId;
  const threadTableId = dependencies.config.airtable.emailThreadsTableId;
  if (options.pipelineSnapshot && typeof dependencies.data.coldOutreachSnapshot === "function") {
    const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
    return dependencies.data.coldOutreachSnapshot({
      rawTableId,
      threadTableId,
      rawFields: BACKLOG_RAW_FIELDS,
      threadFields: BACKLOG_THREAD_FIELDS,
      queuedSince: new Date(now.getTime() - 2 * 86_400_000)
    });
  }
  const [rawRecords, threadRecords] = await Promise.all([
    dependencies.data.listRecords(rawTableId, { fields: BACKLOG_RAW_FIELDS }),
    dependencies.data.listRecords(threadTableId, { fields: BACKLOG_THREAD_FIELDS })
  ]);
  return { rawRecords, threadRecords, rawTableId, threadTableId };
}

function duplicateEmailSummary(records) {
  const counts = new Map();
  for (const record of records) {
    const email = lower(record.fields?.Email);
    if (email) counts.set(email, (counts.get(email) || 0) + 1);
  }
  const groups = [...counts.values()].filter((count) => count > 1);
  return { groups: groups.length, rows: groups.reduce((sum, count) => sum + count, 0) };
}

export async function auditExistingBacklog(dependencies, options = {}) {
  const { rawRecords, threadRecords } = options.rawRecords && options.threadRecords
    ? options
    : await loadRecords(dependencies);
  const index = threadIndex(threadRecords);
  const outscraper = rawRecords.filter((record) => lower(record.fields?.["Source System"]) === "outscraper");
  const overture = rawRecords.filter((record) => lower(record.fields?.["Source System"]) === "overture");
  const untouched = [...outscraper, ...overture].filter((record) => !wasContacted(record, index));
  const withEmail = untouched.filter((record) => lower(record.fields?.Email));
  const withoutEmail = untouched.filter((record) => !lower(record.fields?.Email));
  const duplicateEmails = duplicateEmailSummary(withEmail);
  const verification = verificationCandidates(rawRecords, threadRecords, options);
  const drafts = draftCandidates(rawRecords, threadRecords, options);
  return {
    success: true,
    scanned: rawRecords.length,
    outscraper: outscraper.length,
    overture: overture.length,
    directWebsiteExcluded: rawRecords.filter((record) => lower(record.fields?.["Source System"]) === "site").length,
    untouched: untouched.length,
    withEmail: withEmail.length,
    withoutEmail: withoutEmail.length,
    duplicateEmailGroups: duplicateEmails.groups,
    duplicateEmailRows: duplicateEmails.rows,
    pendingPaidVerification: verification.length,
    readyForDraft: drafts.length,
    overtureReadyForDraft: drafts.filter((record) => lower(record.fields?.["Source System"]) === "overture").length,
    existingDrafts: index.draftIds.size
  };
}

export async function verifyExistingBacklog(dependencies, options = {}) {
  const loaded = options.rawRecords && options.threadRecords ? options : await loadRecords(dependencies);
  const candidates = verificationCandidates(loaded.rawRecords, loaded.threadRecords, options);
  const limit = Math.max(1, Math.min(100, Number(options.limit) || 25));
  const selected = candidates.slice(0, limit);
  const result = await verifyPendingEmails(dependencies, {
    records: loaded.rawRecords,
    sourceSystems: ["outscraper", "overture"],
    eligibleRecordIds: new Set(selected.map((record) => record.id)),
    allowCanonicalDuplicates: true,
    limit,
    concurrency: options.concurrency,
    dryRun: options.dryRun,
    dns: options.dns,
    now: options.now
  });
  return { ...result, backlogRemainingBeforeRun: candidates.length };
}

async function mapConcurrent(items, concurrency, operation) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await operation(items[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(items.length, concurrency) }, worker));
  return results;
}

async function generateBacklogEmail(dependencies, lead) {
  let provider = "unknown";
  const trackedWriter = (client, name) => client?.writeEmail ? {
    async writeEmail(prompt) {
      const output = await client.writeEmail(prompt);
      provider = name;
      return output;
    }
  } : null;
  try {
    return {
      ...(await generateEmailForLead({
        claude: trackedWriter(dependencies.claude, "claude"),
        groq: trackedWriter(dependencies.groq, "groq"),
        emailQualityGate: Boolean(dependencies.emailQualityGate)
      }, lead, "v2")),
      provider
    };
  } catch {
    return {
      ...deterministicModernEmail(lead),
      provider: "deterministic"
    };
  }
}

export async function prepareExistingBacklogDrafts(dependencies, options = {}) {
  const loaded = options.rawRecords && options.threadRecords ? options : await loadRecords(dependencies);
  const limit = Math.max(1, Math.min(50, Number(options.limit) || 10));
  const candidates = draftCandidates(loaded.rawRecords, loaded.threadRecords, options).slice(0, limit);
  const summary = {
    success: true,
    dryRun: Boolean(options.dryRun),
    selected: candidates.length,
    drafted: 0,
    errors: 0,
    results: []
  };
  if (options.dryRun) return summary;
  const threadFields = dependencies.config.airtable.emailThreadFields;
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const results = await mapConcurrent(candidates, Math.max(1, Math.min(5, Number(options.concurrency) || 3)), async (record) => {
    const lead = leadFromEmailRecord(record);
    try {
      const email = await generateBacklogEmail(dependencies, lead);
      const draft = await dependencies.data.createRecord(loaded.threadTableId, {
        [threadFields.subject]: email.subject,
        [threadFields.body]: email.body,
        [threadFields.direction]: "outgoing",
        [threadFields.contactName]: lead.fullName,
        [threadFields.sender]: dependencies.config.emailExport.senderLabel,
        [threadFields.rawBusinessRecord]: [record.id],
        "Drafted At": now.toISOString(),
        "Draft Prompt Version": DRAFT_VERSION,
        "Draft Source": "existing_backlog",
        "Draft Model Provider": email.provider,
        [threadFields.businessName]: lead.businessName,
        [threadFields.recipientEmail]: lead.email,
        [threadFields.status]: "draft",
        [threadFields.searchText]: `${email.body}${email.subject}`
      });
      await dependencies.data.updateRecordInTable(loaded.rawTableId, record.id, {
        "Draft Status": "prepared",
        "Draft Email Thread ID": draft.id,
        "Draft Prepared At": now.toISOString(),
        "Draft Prompt Version": DRAFT_VERSION,
        "Cold Outreach Queue": "draft_ready",
        "Cold Outreach Updated At": now.toISOString()
      });
      loaded.threadRecords.push(draft);
      Object.assign(record.fields, {
        "Draft Status": "prepared",
        "Draft Email Thread ID": draft.id,
        "Draft Prepared At": now.toISOString(),
        "Draft Prompt Version": DRAFT_VERSION,
        "Cold Outreach Queue": "draft_ready",
        "Cold Outreach Updated At": now.toISOString()
      });
      return { recordId: record.id, businessName: lead.businessName, outcome: "drafted" };
    } catch (error) {
      return {
        recordId: record.id,
        businessName: lead.businessName,
        outcome: "error",
        code: error.code || "DRAFT_FAILED",
        upstreamStatus: error.upstreamStatus || null,
        details: text(error.upstreamDetails || error.message).slice(0, 300)
      };
    }
  });
  for (const result of results) {
    if (result.outcome === "drafted") summary.drafted += 1;
    else summary.errors += 1;
    summary.results.push(result);
  }
  return summary;
}

async function bulkUpdate(data, tableId, updates) {
  if (!updates.length) return [];
  if (typeof data.updateRecordsInTable === "function") {
    const results = [];
    for (let index = 0; index < updates.length; index += 1000) {
      results.push(...await data.updateRecordsInTable(tableId, updates.slice(index, index + 1000)));
    }
    return results;
  }
  return mapConcurrent(updates, 5, (update) => data.updateRecordInTable(tableId, update.id, update.fields));
}

export async function markExistingUnsentBacklog(dependencies, options = {}) {
  const loaded = options.rawRecords && options.threadRecords ? options : await loadRecords(dependencies);
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const index = threadIndex(loaded.threadRecords);
  const ordered = loaded.rawRecords
    .filter(isDraftableBacklogSource)
    .sort((left, right) => String(left.createdTime || "").localeCompare(String(right.createdTime || "")) || left.id.localeCompare(right.id));
  const canonicalByEmail = new Map();
  for (const record of ordered) {
    const email = lower(record.fields?.Email);
    if (email && !canonicalByEmail.has(email)) canonicalByEmail.set(email, record.id);
  }
  const counts = {};
  const updates = [];
  const maxAgeDays = Math.max(1, Number(options.maxAgeDays) || dependencies.config.millionVerifier.maxAgeDays);
  for (const record of ordered) {
    const fields = record.fields || {};
    const email = lower(fields.Email);
    let status;
    if (wasContacted(record, index)) status = "queued_in_instantly";
    else if (!email) status = "missing_email";
    else if (canonicalByEmail.get(email) !== record.id) status = "duplicate_blocked";
    else if (["rejected", "invalid"].includes(lower(fields["Lead Decision"])) || lower(fields["Email Status"]) === "rejected") status = "rejected_verification";
    else if (safeCurrentVerification(fields, now, maxAgeDays)) {
      status = index.draftIds.has(record.id) || index.draftEmails.has(email) ? "draft_ready" : "ready_for_copy";
    } else status = "pending_verification";
    counts[status] = (counts[status] || 0) + 1;
    if (lower(fields["Cold Outreach Queue"]) !== status) {
      updates.push({
        id: record.id,
        fields: {
          "Cold Outreach Queue": status,
          "Cold Outreach Updated At": now.toISOString()
        }
      });
    }
  }
  if (!options.dryRun) await bulkUpdate(dependencies.data, loaded.rawTableId, updates);
  return {
    success: true,
    dryRun: Boolean(options.dryRun),
    scanned: ordered.length,
    marked: updates.length,
    counts
  };
}

function localDateKey(date, timeZone) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(date);
}

function preparedDrafts(rawRecords, threadRecords, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const maxAgeDays = Math.max(1, Number(options.maxAgeDays) || 30);
  const rawById = new Map(rawRecords.map((record) => [record.id, record]));
  return (threadRecords || []).map((thread) => {
    const rawId = linkedIds(thread.fields?.["Business ID"])[0];
    return { thread, raw: rawById.get(rawId) };
  }).filter(({ thread, raw }) => {
    if (!raw || lower(thread.fields?.["Reply Status"]) !== "draft") return false;
    if (text(thread.fields?.["Draft Prompt Version"]) !== DRAFT_VERSION) return false;
    if (!text(thread.fields?.Subject) || !text(thread.fields?.Body)) return false;
    return safeCurrentVerification(raw.fields || {}, now, maxAgeDays);
  }).sort((left, right) => String(left.thread.createdTime || "").localeCompare(String(right.thread.createdTime || "")) || left.thread.id.localeCompare(right.thread.id));
}

export async function uploadPreparedBacklogDrafts(dependencies, options = {}) {
  const loaded = options.rawRecords && options.threadRecords ? options : await loadRecords(dependencies);
  const limit = Math.max(1, Math.min(50, Number(options.limit) || 10));
  const selected = preparedDrafts(loaded.rawRecords, loaded.threadRecords, options).slice(0, limit);
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const summary = { success: true, selected: selected.length, uploaded: 0, failed: 0, results: [] };
  if (options.dryRun) return { ...summary, dryRun: true };
  const tf = dependencies.config.airtable.emailThreadFields;
  const results = await mapConcurrent(selected, Math.max(1, Math.min(3, Number(options.concurrency) || 2)), async ({ thread, raw }) => {
    const lead = leadFromEmailRecord(raw);
    try {
      const instantLead = await ensureInstantlyLead(dependencies.instantly, {
        campaign: dependencies.config.emailExport.campaignId,
        email: lead.email,
        website: lead.website || null,
        last_name: lead.lastName || null,
        first_name: lead.firstName || null,
        company_name: lead.businessName || null,
        custom_variables: {
          city: lead.city,
          subject: text(thread.fields?.Subject),
          emailBody: text(thread.fields?.Body),
          businessId: raw.id,
          airtableRecordId: raw.id,
          websiteGenerator: lead.websiteGenerator
        },
        skip_if_in_workspace: true,
        skip_if_in_campaign: true,
        verify_leads_on_import: false
      }, lead.email, dependencies.config.emailExport.campaignId);
      await dependencies.data.updateRecordInTable(loaded.threadTableId, thread.id, {
        [tf.status]: "queued",
        [tf.instantlyLeadId]: instantLead.id,
        "Queued At": now.toISOString()
      });
      await dependencies.data.updateRecordInTable(loaded.rawTableId, raw.id, {
        "Cold Outreach Queue": "queued_in_instantly",
        "Instantly Lead ID": instantLead.id,
        "Instantly Queued At": now.toISOString(),
        "Cold Outreach Updated At": now.toISOString()
      });
      Object.assign(thread.fields, { [tf.status]: "queued", [tf.instantlyLeadId]: instantLead.id, "Queued At": now.toISOString() });
      Object.assign(raw.fields, {
        "Cold Outreach Queue": "queued_in_instantly",
        "Instantly Lead ID": instantLead.id,
        "Instantly Queued At": now.toISOString(),
        "Cold Outreach Updated At": now.toISOString()
      });
      return { recordId: raw.id, threadId: thread.id, instantlyLeadId: instantLead.id, outcome: "uploaded" };
    } catch (error) {
      await dependencies.data.updateRecordInTable(loaded.rawTableId, raw.id, {
        "Cold Outreach Queue": "upload_retry",
        "Cold Outreach Error": text(error.message).slice(0, 300),
        "Cold Outreach Updated At": now.toISOString()
      });
      return { recordId: raw.id, threadId: thread.id, outcome: "failed", code: error.code || "INSTANTLY_UPLOAD_FAILED" };
    }
  });
  for (const result of results) {
    if (result.outcome === "uploaded") summary.uploaded += 1;
    else summary.failed += 1;
    summary.results.push(result);
  }
  return summary;
}

export async function runDailyColdOutreachBatch(dependencies, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const dailyLimit = Math.max(1, Math.min(100, Number(options.dailyLimit) || dependencies.config.emailExport.dailyLimit));
  const runLimit = Math.max(1, Math.min(20, Number(options.runLimit) || dependencies.config.emailExport.runLimit));
  const loaded = await loadRecords(dependencies, { pipelineSnapshot: true, now });
  const markedBefore = options.refreshBacklogStatuses
    ? await markExistingUnsentBacklog(dependencies, { ...loaded, now })
    : { success: true, skipped: true, reason: "PIPELINE_UPDATES_QUEUE_INCREMENTALLY" };
  const today = localDateKey(now, dependencies.config.emailExport.timezone);
  const uploadedToday = loaded.threadRecords.filter((record) => {
    if (!["queued", "sent", "delivered", "replied"].includes(lower(record.fields?.["Reply Status"]))) return false;
    const queuedAt = Date.parse(text(record.fields?.["Queued At"]));
    return Number.isFinite(queuedAt) && localDateKey(new Date(queuedAt), dependencies.config.emailExport.timezone) === today;
  }).length;
  const remaining = Math.max(0, dailyLimit - uploadedToday);
  if (!remaining) {
    return { success: true, dailyLimit, uploadedToday, remaining: 0, marked: markedBefore, verification: null, drafts: null, upload: null };
  }
  const verification = await verifyExistingBacklog(dependencies, {
    ...loaded,
    // Keep the half-hourly function comfortably inside its execution window.
    // Six daily runs still provide enough verification headroom for 50 uploads.
    limit: Math.min(Math.max(1, Math.min(15, Number(options.verificationLimit) || 15)), remaining),
    concurrency: options.verificationConcurrency,
    now
  });
  const drafts = await prepareExistingBacklogDrafts(dependencies, {
    ...loaded,
    limit: Math.min(runLimit, remaining),
    concurrency: options.draftConcurrency,
    now
  });
  const upload = await uploadPreparedBacklogDrafts(dependencies, {
    ...loaded,
    limit: Math.min(runLimit, remaining),
    concurrency: options.uploadConcurrency,
    now
  });
  return {
    success: true,
    dailyLimit,
    uploadedToday,
    remainingBeforeRun: remaining,
    verification,
    drafts,
    upload,
    marked: markedBefore
  };
}

export const backlogDraftVersion = DRAFT_VERSION;
