import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import {
  auditExistingBacklog,
  markExistingUnsentBacklog,
  prepareExistingBacklogDrafts,
  runDailyColdOutreachBatch,
  verifyExistingBacklog
} from "./backlog-preparation.js";
import { configureReplyMailboxes, listReplyMailboxState, readReplyMailboxSettings } from "./instantly-mailboxes.js";
import { processInstantlyReply } from "./instantly-replies.js";
import { createRuntimeDependencies } from "./runtime.js";
import { runFirstSketch } from "./first-sketch.js";
import { planSafeUnsentLeadDedupe } from "./lead-dedupe.js";
import { applyExternalVerificationResults, pendingVerificationBatch } from "./overture-leads.js";

const COOKIE_NAME = "sitesnap_dashboard";
const SESSION_SECONDS = 12 * 60 * 60;

function text(value) {
  return String(value ?? "").trim();
}

function lower(value) {
  return text(value).toLowerCase();
}

function linkedRecordId(value) {
  if (Array.isArray(value)) return text(value[0]);
  const raw = text(value);
  if (!raw.startsWith("[")) return raw;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? text(parsed[0]) : "";
  } catch {
    return "";
  }
}

function hasBusinessProfile(fields) {
  return Boolean([
    fields.Website,
    fields["Company Facebook"],
    fields["Company Instagram"],
    fields["Company LinkedIn"],
    fields["Company YouTube"],
    fields.About,
    fields.Description,
    fields["Main Photo URL"]
  ].some((value) => text(value)) || ((text(fields["Place ID"]) || text(fields.CID)) && (
    text(fields.Rating) || text(fields.Reviews) || text(fields["Working Hours"]) || text(fields.Subtypes)
  )));
}

function queuedInstantlyStatus(value) {
  return ["queued", "sent", "delivered", "replied"].includes(lower(value));
}

function safeEqual(left, right) {
  const a = Buffer.from(text(left));
  const b = Buffer.from(text(right));
  return a.length === b.length && timingSafeEqual(a, b);
}

function signature(payload, key) {
  return createHmac("sha256", key).update(payload).digest("base64url");
}

export function createDashboardSession(key, options = {}) {
  const now = Math.floor(Number(options.now || Date.now()) / 1000);
  const payload = Buffer.from(JSON.stringify({ v: 1, exp: now + SESSION_SECONDS })).toString("base64url");
  return `${payload}.${signature(payload, key)}`;
}

export function verifyDashboardSession(token, key, options = {}) {
  try {
    const [payload, suppliedSignature, extra] = text(token).split(".");
    if (!payload || !suppliedSignature || extra) return false;
    if (!safeEqual(suppliedSignature, signature(payload, key))) return false;
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    const now = Math.floor(Number(options.now || Date.now()) / 1000);
    return claims.v === 1 && Number(claims.exp) > now;
  } catch {
    return false;
  }
}

export async function simulatePositiveReplyTest(dependencies, options = {}) {
  const { config, data } = dependencies;
  const rawTableId = config.airtable.rawOutscraperTableId;
  const threadTableId = config.airtable.emailThreadsTableId;
  const jobTableId = config.airtable.tableId;
  const [rawRecords, threadRecords, generationRecords] = await Promise.all([
    data.listRecords(rawTableId, { fields: [
      "Business Name", "Email", "Website", "Category", "Source System", "Lead Decision",
      "Email Validation Status", "Email Status", "Company Facebook", "Company Instagram",
      "Company LinkedIn", "Company YouTube", "Place ID", "CID", "About", "Description",
      "Main Photo URL", "Rating", "Reviews", "Working Hours", "Subtypes"
    ] }),
    data.listRecords(threadTableId, { fields: [
      "Business ID", "Business Name", "To Email", "Subject", "Reply Status", "Queued At",
      "Instantly Lead ID", "Gmail Thread ID"
    ] }),
    data.listRecords(jobTableId, { fields: [
      "Business ID", "Delivery Channel", "Sketch Delivery Status"
    ] })
  ]);
  const rawById = new Map(rawRecords.map((record) => [record.id, record]));
  const blockedBusinessIds = new Set(generationRecords.filter((record) => {
    const fields = record.fields || {};
    const channel = lower(fields["Delivery Channel"]);
    if (channel === "dashboard_test") return true;
    return channel === "instantly_reply"
      && !["sent", "rejected", "disqualified", "blocked"].includes(lower(fields["Sketch Delivery Status"]));
  }).map((record) => linkedRecordId(record.fields?.["Business ID"])).filter(Boolean));
  const requestedRecordId = text(options.recordId);
  const diagnostics = {
    rawRecords: rawRecords.length,
    threadRecords: threadRecords.length,
    generationRecords: generationRecords.length,
    linkedBusiness: 0,
    leadFound: 0,
    notBlocked: 0,
    queuedInInstantly: 0,
    emailMatched: 0,
    businessProfile: 0
  };
  const candidates = threadRecords.filter((thread) => {
    const fields = thread.fields || {};
    const businessId = linkedRecordId(fields["Business ID"]);
    const lead = rawById.get(businessId);
    const leadFields = lead?.fields || {};
    if (businessId) diagnostics.linkedBusiness += 1;
    if (lead) diagnostics.leadFound += 1;
    if (!lead || !businessId || blockedBusinessIds.has(businessId)) return false;
    diagnostics.notBlocked += 1;
    if (requestedRecordId && businessId !== requestedRecordId) return false;
    if (!queuedInstantlyStatus(fields["Reply Status"])) return false;
    diagnostics.queuedInInstantly += 1;
    if (lower(fields["To Email"]) !== lower(leadFields.Email)) return false;
    diagnostics.emailMatched += 1;
    if (!hasBusinessProfile(leadFields)) return false;
    diagnostics.businessProfile += 1;
    return true;
  }).sort((a, b) => {
    const verificationScore = (thread) => {
      const lead = rawById.get(linkedRecordId(thread.fields?.["Business ID"]));
      const fields = lead?.fields || {};
      const decision = lower(fields["Lead Decision"]);
      const verification = lower(fields["Email Validation Status"] || fields["Email Status"]);
      return decision === "approved" || ["good", "valid", "safe"].includes(verification) ? 1 : 0;
    };
    return verificationScore(b) - verificationScore(a)
      || String(b.fields?.["Queued At"] || b.createdTime || "")
        .localeCompare(String(a.fields?.["Queued At"] || a.createdTime || ""));
  });
  const outgoing = candidates[0];
  if (!outgoing) {
    const error = new Error("No verified Instantly lead with a usable business profile is available for a safe reply test");
    error.code = "NO_SAFE_INSTANTLY_TEST_LEAD";
    error.status = 409;
    error.diagnostics = diagnostics;
    throw error;
  }
  const businessId = linkedRecordId(outgoing.fields?.["Business ID"]);
  const lead = rawById.get(businessId);
  const leadFields = lead.fields || {};
  const mailboxState = await (dependencies.readMailboxSettings || readReplyMailboxSettings)(data, config);
  const mailbox = lower(mailboxState.enabled[0]);
  if (!mailbox) {
    const error = new Error("No reply mailbox is enabled");
    error.code = "NO_ENABLED_REPLY_MAILBOX";
    error.status = 409;
    throw error;
  }

  const messageId = text(options.messageId) || `sitesnap-dashboard-test-${randomUUID()}`;
  const now = text(options.now) || new Date().toISOString();
  const simulatedData = new Proxy(data, {
    get(target, property) {
      if (property === "updateRecordInTable") {
        return async (tableId, recordId, fields) => {
          if (tableId === rawTableId) return { id: recordId, fields, simulated: true };
          return target.updateRecordInTable(tableId, recordId, fields);
        };
      }
      if (property === "createRecord") {
        return async (tableId, fields) => {
          if (tableId === threadTableId && lower(fields.Direction) === "incoming") {
            return target.createRecord(tableId, {
              ...fields,
              Subject: `[TEST] ${text(fields.Subject)}`,
              "Reply Status": "test_positive",
              Classification: "test_positive",
              "Classification Reason": "simulated_positive_reply"
            });
          }
          if (tableId === jobTableId) {
            return target.createRecord(tableId, {
              ...fields,
              "Customer Email": config.firstSketch.testRecipient,
              "Generation Status": "TEST - Simulated Positive Reply",
              "Delivery Channel": "dashboard_test",
              "Sketch Delivery Status": "pending_test"
            });
          }
          return target.createRecord(tableId, fields);
        };
      }
      const value = target[property];
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
  const reply = await processInstantlyReply({
    event_type: "reply_received",
    email_account: mailbox,
    lead_email: lower(leadFields.Email),
    email_id: messageId,
    reply_subject: `Re: ${text(outgoing.fields?.Subject || "website sketch")}`,
    reply_text: "Yes, please send the sketch.",
    timestamp: now
  }, { config, data: simulatedData, mailboxSettings: mailboxState });
  if (!reply.sketchQueued || !reply.generationRecordId) {
    const error = new Error("The simulated positive reply did not create a sketch job");
    error.code = "SIMULATED_REPLY_NOT_QUEUED";
    throw error;
  }

  try {
    const generated = await (options.runSketch || runFirstSketch)(reply.generationRecordId, {
      config,
      airtable: data,
      tavily: dependencies.tavily,
      pexels: dependencies.pexels,
      sketchBrief: dependencies.sketchBrief,
      sketchHtml: dependencies.sketchHtml,
      sketchAudit: dependencies.sketchAudit,
      sketchVision: dependencies.sketchVision,
      vercelDelivery: dependencies.vercelDelivery,
      mail: dependencies.mail
    }, { testMode: true });
    if (generated.disqualified || !generated.draftUrl || generated.recipient !== config.firstSketch.testRecipient) {
      const error = new Error(generated.disqualified
        ? `Selected lead was disqualified: ${text(generated.reason) || "unknown reason"}`
        : "The sketch test did not finish with a draft and delivery to the approved test inbox");
      error.code = generated.disqualified ? "TEST_LEAD_DISQUALIFIED" : "TEST_SKETCH_NOT_DELIVERED";
      throw error;
    }
    await data.updateRecordInTable(jobTableId, reply.generationRecordId, {
      "Generation Status": "TEST - Simulated Reply Completed",
      "Sketch Delivery Status": "sent",
      "Draft Site URL": generated.draftUrl,
      "Test Recipient": config.firstSketch.testRecipient,
      "Test Completed At": new Date().toISOString()
    });
    return {
      success: true,
      simulated: true,
      businessId,
      businessName: text(leadFields["Business Name"]),
      recipient: config.firstSketch.testRecipient,
      incomingThreadId: reply.incomingThreadId,
      generationRecordId: reply.generationRecordId,
      draftUrl: generated.draftUrl,
      emailSent: generated.recipient === config.firstSketch.testRecipient
    };
  } catch (error) {
    await data.updateRecordInTable(jobTableId, reply.generationRecordId, {
      "Generation Status": "TEST - Simulated Reply Failed",
      "Sketch Delivery Status": "blocked",
      "Error Log": text(error.message).slice(0, 1000)
    });
    throw error;
  }
}

export async function runRawFirstSketchTest(dependencies, options = {}) {
  const { config, data } = dependencies;
  const rawRecordId = text(options.rawRecordId);
  if (!/^rec[a-zA-Z0-9]{14}$/.test(rawRecordId)) {
    const error = new Error("A valid raw business record ID is required");
    error.code = "INVALID_RAW_RECORD_ID";
    throw error;
  }
  if (typeof data.deleteRecordsFromTable !== "function") {
    const error = new Error("Temporary dashboard test cleanup is not available");
    error.code = "POSTGRES_DELETE_REQUIRED";
    throw error;
  }
  const raw = await data.getRecordFromTable(config.airtable.rawOutscraperTableId, rawRecordId);
  const fields = raw?.fields || {};
  const businessName = text(fields["Business Name"]);
  if (!businessName) {
    const error = new Error("The selected raw record has no business name");
    error.code = "RAW_BUSINESS_NAME_MISSING";
    throw error;
  }

  const job = await data.createRecord(config.airtable.tableId, {
    "Business ID": rawRecordId,
    "Business Name": businessName,
    "Customer Email": config.firstSketch.testRecipient,
    "Generation Status": "TEST - Temporary Raw Lead",
    "Delivery Channel": "dashboard_raw_test",
    "Sketch Delivery Status": "pending_test"
  });
  if (!job?.id) throw new Error("The temporary sketch job could not be created");

  try {
    const generated = await (options.runSketch || runFirstSketch)(job.id, {
      config,
      airtable: data,
      tavily: dependencies.tavily,
      pexels: dependencies.pexels,
      sketchBrief: dependencies.sketchBrief,
      sketchHtml: dependencies.sketchHtml,
      sketchAudit: dependencies.sketchAudit,
      sketchVision: dependencies.sketchVision,
      vercelDelivery: dependencies.vercelDelivery,
      mail: null
    }, { testMode: true, skipEmail: true });
    return {
      ...generated,
      rawRecordId,
      businessName,
      temporaryJobDeleted: true
    };
  } finally {
    await data.deleteRecordsFromTable(config.airtable.tableId, [job.id]);
  }
}

function cookies(request) {
  return Object.fromEntries(text(request.headers?.cookie).split(";").map((part) => {
    const index = part.indexOf("=");
    if (index < 0) return ["", ""];
    try {
      return [part.slice(0, index).trim(), decodeURIComponent(part.slice(index + 1).trim())];
    } catch {
      return ["", ""];
    }
  }).filter(([name]) => name));
}

function dashboardKey() {
  return text(process.env.DASHBOARD_ACCESS_KEY);
}

function authenticated(request, key) {
  return verifyDashboardSession(cookies(request)[COOKIE_NAME], key);
}

function countBy(records, field, fallback = "לא מסווג") {
  const counts = {};
  for (const record of records) {
    const value = text(record.fields?.[field]) || fallback;
    counts[value] = (counts[value] || 0) + 1;
  }
  return counts;
}

function recent(records, limit) {
  return [...records]
    .sort((a, b) => String(b.createdTime || "").localeCompare(String(a.createdTime || "")))
    .slice(0, limit);
}

function rawLeadSummary(record) {
  const fields = record.fields || {};
  return {
    id: record.id,
    createdTime: record.createdTime,
    businessName: text(fields["Business Name"]),
    email: text(fields.Email),
    website: text(fields.Website),
    category: text(fields.Category),
    city: text(fields.City),
    state: text(fields["State Code"] || fields.State),
    source: text(fields["Source System"]),
    sourceRun: text(fields["Source Run Name"]),
    score: Number(fields["Lead Score"]) || null,
    status: text(fields["Lead Status"]),
    decision: text(fields["Lead Decision"]),
    decisionReason: text(fields["Lead Decision Reason"] || fields["Lead Rejection Reason"]),
    verification: text(fields["Email Validation Status"]),
    emailStatus: text(fields["Email Status"]),
    enrichmentStatus: text(fields["Email Enrichment Status"]),
    emailSourceUrl: text(fields["Email Source URL"]),
    emailSourceType: text(fields["Email Source Type"])
  };
}

function threadSummary(record) {
  const fields = record.fields || {};
  return {
    id: record.id,
    createdTime: record.createdTime,
    businessName: text(fields["Business Name"]),
    email: text(fields["To Email"]),
    subject: text(fields.Subject),
    status: text(fields["Reply Status"]),
    queuedAt: text(fields["Queued At"]),
    sentAt: text(fields["Sent At"])
  };
}

function jobSummary(record) {
  const fields = record.fields || {};
  return {
    id: record.id,
    createdTime: record.createdTime,
    businessName: text(fields["Business Name"]),
    customerEmail: text(fields["Customer Email"]),
    status: text(fields["Generation Status"]),
    draftUrl: text(fields["Draft Site URL"]),
    generatedUrl: text(fields["Generated Site URL"]),
    finalDomain: text(fields["final domain"]),
    notes: text(fields["Error Log"] || fields.Notes).slice(0, 300)
  };
}

function dailyCounts(records, days = 14) {
  const today = new Date();
  const buckets = [];
  const byDate = new Map();
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const date = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - offset));
    const key = date.toISOString().slice(0, 10);
    const bucket = { date: key, count: 0 };
    buckets.push(bucket);
    byDate.set(key, bucket);
  }
  for (const record of records) {
    const key = text(record.createdTime).slice(0, 10);
    if (byDate.has(key)) byDate.get(key).count += 1;
  }
  return buckets;
}

export async function buildDashboardOverview(data, config) {
  if (typeof data.dashboardSnapshot === "function") {
    const [tables, snapshot] = await Promise.all([
      data.listTables(),
      data.dashboardSnapshot({
        rawTableId: config.airtable.rawOutscraperTableId,
        threadTableId: config.airtable.emailThreadsTableId,
        jobTableId: config.airtable.tableId
      })
    ]);
    return {
      generatedAt: new Date().toISOString(),
      summary: {
        totalRecords: tables.reduce((sum, table) => sum + table.recordCount, 0),
        importedFromAirtable: tables.reduce((sum, table) => sum + table.importedCount, 0),
        managedLocally: tables.reduce((sum, table) => sum + table.liveCount, 0),
        ...snapshot.summary
      },
      tables,
      breakdowns: snapshot.breakdowns,
      activity: snapshot.activity,
      recent: {
        leads: snapshot.recent.leads.map(rawLeadSummary),
        emailThreads: snapshot.recent.emailThreads.map(threadSummary),
        generationJobs: snapshot.recent.generationJobs.map(jobSummary)
      },
      systems: [
        { name: "Neon", status: "active", detail: "מסד הנתונים הראשי" },
        { name: "Airtable", status: "disconnected", detail: "המידע ההיסטורי נמצא ב‑Neon" },
        { name: "Make", status: "partial", detail: "התרחישים שהועברו כבויים; הקוד המקומי הוא המסלול הראשי" },
        { name: "Outscraper", status: "disconnected", detail: "כל נקודות החיבור כבויות; הקוד נשמר לחיבור עתידי" },
        { name: "Overture", status: "active", detail: "איסוף יומי, סינון, איתור מייל ציבורי ותיעוד המקור" },
        { name: "Website quality", status: "active", detail: "בדיקה טכנית חינמית; Claude Haiku רק למקרים גבוליים" },
        { name: "Instantly", status: "active", detail: "אימות בתשלום כבוי בייבוא" }
      ],
      workflowUrl: "https://github.com/levydave1/trysitesnap/actions/workflows/overture-leads.yml"
    };
  }
  const [tables, rawRecords, threadRecords, generationRecords] = await Promise.all([
    data.listTables(),
    data.listRecords(config.airtable.rawOutscraperTableId, { fields: [
      "Business Name", "Email", "Website", "Category", "City", "State", "State Code",
      "Source System", "Source Run Name", "Lead Score", "Lead Status", "Lead Decision", "Lead Decision Reason", "Lead Rejection Reason",
      "Email Validation Status", "Email Status", "Email Eligible", "Email Enrichment Status", "Email Source URL", "Email Source Type"
      , "Website Quality Status", "Website Quality Decision", "Website Quality Reason", "Website Quality AI Cost USD"
    ] }),
    data.listRecords(config.airtable.emailThreadsTableId, { fields: [
      "Business ID", "Business Name", "To Email", "Subject", "Reply Status", "Queued At", "Sent At"
    ] }),
    data.listRecords(config.airtable.tableId, { fields: [
      "Business Name", "Customer Email", "Generation Status", "Draft Site URL",
      "Generated Site URL", "final domain", "Error Log", "Notes"
    ] })
  ]);

  const rawStatus = countBy(rawRecords, "Lead Decision");
  const verification = countBy(rawRecords, "Email Validation Status");
  const threadStatus = countBy(threadRecords, "Reply Status");
  const generationStatus = countBy(generationRecords, "Generation Status");
  const websiteQualityEligibleDecisions = new Set(["eligible", "profile_only_eligible"]);
  const pending = rawRecords.filter((record) => {
    if (lower(record.fields?.["Lead Decision"]) !== "pending_verification") return false;
    if (!["overture", "outscraper"].includes(lower(record.fields?.["Source System"]))) return true;
    return websiteQualityEligibleDecisions.has(lower(record.fields?.["Website Quality Decision"]));
  }).length;
  const candidates = rawRecords.filter((record) => lower(record.fields?.["Lead Status"]) === "candidate").length;
  const emailsFound = rawRecords.filter((record) => lower(record.fields?.["Email Enrichment Status"]) === "found").length;
  const emailsNotFound = rawRecords.filter((record) => lower(record.fields?.["Email Enrichment Status"]) === "not_found").length;
  const approved = rawRecords.filter((record) => lower(record.fields?.["Lead Decision"]) === "approved").length;
  const rejected = rawRecords.filter((record) => lower(record.fields?.["Lead Decision"]) === "rejected").length;
  const queued = threadRecords.filter((record) => ["queued", "sent", "delivered", "replied"].includes(lower(record.fields?.["Reply Status"]))).length;
  const sketches = generationRecords.filter((record) => text(record.fields?.["Draft Site URL"] || record.fields?.["Generated Site URL"])).length;
  const websiteQualityEligible = rawRecords.filter((record) => ["eligible", "profile_only_eligible"].includes(lower(record.fields?.["Website Quality Decision"]))).length;
  const websiteQualityRejected = rawRecords.filter((record) => lower(record.fields?.["Website Quality Decision"]) === "rejected").length;
  const websiteQualityPending = rawRecords.filter((record) => lower(record.fields?.["Source System"]) === "overture" && lower(record.fields?.["Lead Decision"]) === "pending_verification" && !text(record.fields?.["Website Quality Decision"])).length;
  const websiteQualityAiCostUsd = rawRecords.reduce((sum, record) => sum + (Number(record.fields?.["Website Quality AI Cost USD"]) || 0), 0);

  return {
    generatedAt: new Date().toISOString(),
    summary: {
      totalRecords: tables.reduce((sum, table) => sum + table.recordCount, 0),
      importedFromAirtable: tables.reduce((sum, table) => sum + table.importedCount, 0),
      managedLocally: tables.reduce((sum, table) => sum + table.liveCount, 0),
      leads: rawRecords.length,
      candidates,
      emailsFound,
      emailsNotFound,
      websiteQualityEligible,
      websiteQualityRejected,
      websiteQualityPending,
      websiteQualityAiCostUsd: Number(websiteQualityAiCostUsd.toFixed(6)),
      pendingVerification: pending,
      approved,
      rejected,
      queuedInInstantly: queued,
      generationJobs: generationRecords.length,
      sketches
    },
    tables,
    breakdowns: {
      sources: countBy(rawRecords, "Source System"),
      leadDecisions: rawStatus,
      leadStatuses: countBy(rawRecords, "Lead Status"),
      enrichment: countBy(rawRecords, "Email Enrichment Status"),
      verification,
      websiteQuality: countBy(rawRecords, "Website Quality Decision"),
      emailThreads: threadStatus,
      generation: generationStatus
    },
    activity: {
      leadsByDay: dailyCounts(rawRecords),
      emailsByDay: dailyCounts(threadRecords)
    },
    recent: {
      leads: recent(rawRecords, 30).map(rawLeadSummary),
      emailThreads: recent(threadRecords, 20).map(threadSummary),
      generationJobs: recent(generationRecords, 20).map(jobSummary)
    },
    systems: [
      { name: "Neon", status: "active", detail: "מסד הנתונים הראשי" },
      { name: "Airtable", status: "disconnected", detail: "המידע ההיסטורי נמצא ב‑Neon" },
      { name: "Make", status: "partial", detail: "התרחישים שהועברו כבויים; הקוד המקומי הוא המסלול הראשי" },
      { name: "Outscraper", status: "disconnected", detail: "כל נקודות החיבור כבויות; הקוד נשמר לחיבור עתידי" },
      { name: "Overture", status: "active", detail: "איסוף יומי, סינון, איתור מייל ציבורי ותיעוד המקור" },
      { name: "Website quality", status: "active", detail: "בדיקה טכנית חינמית; Claude Haiku רק למקרים גבוליים" },
      { name: "Instantly", status: "active", detail: "אימות בתשלום כבוי בייבוא" }
    ],
    workflowUrl: "https://github.com/levydave1/trysitesnap/actions/workflows/overture-leads.yml"
  };
}

function limitedValue(value) {
  if (value === null || value === undefined) return "";
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  return serialized.length > 1500 ? `${serialized.slice(0, 1500)}…` : serialized;
}

function safeRecord(record) {
  return {
    id: record.id,
    createdTime: record.createdTime,
    fields: Object.fromEntries(Object.entries(record.fields || {}).map(([key, value]) => [key, limitedValue(value)]))
  };
}

function csvCell(value) {
  let normalized = String(value ?? "");
  if (/^[=+\-@]/.test(normalized)) normalized = `'${normalized}`;
  return /[",\r\n]/.test(normalized) ? `"${normalized.replaceAll('"', '""')}"` : normalized;
}

function verificationCsv(records) {
  const rows = pendingVerificationBatch(records, 2000);
  return [
    "record_id,email,business_name,website",
    ...rows.map((row) => [row.record_id, row.email, row.business_name, row.website].map(csvCell).join(","))
  ].join("\r\n");
}

export async function leadDashboardHandler(request, response) {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  const key = dashboardKey();
  if (!key) return response.status(503).json({ success: false, code: "DASHBOARD_NOT_CONFIGURED" });
  const action = lower(request.body?.action || request.query?.action || "overview");

  if (request.method === "POST" && action === "login") {
    if (!safeEqual(request.body?.password, key)) return response.status(401).json({ success: false, code: "INVALID_LOGIN" });
    const session = createDashboardSession(key);
    response.setHeader("Set-Cookie", `${COOKIE_NAME}=${encodeURIComponent(session)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_SECONDS}`);
    return response.status(200).json({ success: true });
  }

  if (!authenticated(request, key)) return response.status(401).json({ success: false, code: "UNAUTHORIZED" });
  if (request.method === "POST" && request.headers?.["x-sitesnap-dashboard"] !== "1") {
    return response.status(403).json({ success: false, code: "CSRF_CHECK_FAILED" });
  }

  const dependencies = createRuntimeDependencies({ airtable: true });
  const data = dependencies.airtable;
  if (typeof data.listTables !== "function" || typeof data.browseRecords !== "function") {
    return response.status(503).json({ success: false, code: "POSTGRES_DASHBOARD_REQUIRED" });
  }

  try {
    if(request.method==="POST"&&["copy_apply","copy_verify"].includes(action)){
      const {applyCopies,verifyCopies}=await import("./copy-refresh.js");
      return response.status(200).json(action==="copy_apply"?await applyCopies(request.body):await verifyCopies());
    }
    if (request.method === "POST" && ["copy_audit","copy_snapshot","copy_progress"].includes(action)) {
      const {auditCopy,progress}=await import("./copy-refresh.js");
      return response.status(200).json(action==="copy_progress"?await progress():await auditCopy(data,action==="copy_snapshot"));
    }
    if (request.method === "GET" && action === "overview") {
      return response.status(200).json({ success: true, ...(await buildDashboardOverview(data, dependencies.config)) });
    }
    if (request.method === "GET" && action === "records") {
      const tables = await data.listTables();
      const tableId = text(request.query?.table_id);
      if (!tables.some((table) => table.id === tableId)) return response.status(400).json({ success: false, code: "INVALID_TABLE" });
      const result = await data.browseRecords(tableId, {
        limit: request.query?.limit,
        offset: request.query?.offset,
        search: request.query?.q
      });
      return response.status(200).json({ success: true, ...result, records: result.records.map(safeRecord) });
    }
    if (request.method === "GET" && action === "verification_csv") {
      const records = await data.listRecords(dependencies.config.airtable.rawOutscraperTableId, {
        fields: ["Email", "Business Name", "Website", "Source System", "Lead Decision"]
      });
      response.setHeader("Content-Type", "text/csv; charset=utf-8");
      response.setHeader("Content-Disposition", `attachment; filename="sitesnap-verification-${new Date().toISOString().slice(0, 10)}.csv"`);
      return response.status(200).send(`\uFEFF${verificationCsv(records)}`);
    }
    if (request.method === "GET" && action === "backlog_audit") {
      const result = await auditExistingBacklog({ config: dependencies.config, data });
      return response.status(200).json(result);
    }
    if (request.method === "POST" && action === "backlog_mark") {
      if (request.body?.confirm !== "MARK_UNSENT_BACKLOG") {
        return response.status(400).json({ success: false, code: "BACKLOG_MARK_CONFIRMATION_REQUIRED" });
      }
      const result = await markExistingUnsentBacklog({ config: dependencies.config, data });
      console.log(JSON.stringify({ event: "existing_backlog_marked", ...result }));
      return response.status(200).json(result);
    }
    if (request.method === "GET" && action === "reply_mailboxes") {
      const runtime = createRuntimeDependencies({ airtable: true, instantly: true });
      const result = await listReplyMailboxState({
        config: runtime.config,
        data: runtime.airtable,
        instantly: runtime.instantly
      });
      return response.status(200).json({ success: true, ...result });
    }
    if (request.method === "POST" && action === "save_reply_mailboxes") {
      if (request.body?.confirm !== "SAVE_REPLY_MAILBOXES") {
        return response.status(400).json({ success: false, code: "MAILBOX_CONFIRMATION_REQUIRED" });
      }
      const runtime = createRuntimeDependencies({ airtable: true, instantly: true });
      const result = await configureReplyMailboxes({
        config: runtime.config,
        data: runtime.airtable,
        instantly: runtime.instantly
      }, request.body?.mailboxes);
      console.log(JSON.stringify({ event: "instantly_reply_mailboxes_saved", enabled: result.enabled, webhookId: result.webhook?.id || null }));
      return response.status(200).json(result);
    }
    if (request.method === "POST" && action === "backlog_verify") {
      if (request.body?.confirm !== "VERIFY_EXISTING_BACKLOG") {
        return response.status(400).json({ success: false, code: "BACKLOG_VERIFICATION_CONFIRMATION_REQUIRED" });
      }
      const dryRun = request.body?.dry_run === true;
      const runtime = createRuntimeDependencies({ airtable: true, millionVerifier: !dryRun });
      const result = await verifyExistingBacklog({
        config: runtime.config,
        data: runtime.airtable,
        millionVerifier: runtime.millionVerifier
      }, {
        limit: request.body?.limit,
        concurrency: request.body?.concurrency,
        dryRun
      });
      console.log(JSON.stringify({ event: "existing_backlog_verification_completed", ...result, results: undefined }));
      return response.status(200).json(result);
    }
    if (request.method === "POST" && action === "backlog_draft") {
      if (request.body?.confirm !== "PREPARE_EXISTING_BACKLOG_DRAFTS") {
        return response.status(400).json({ success: false, code: "BACKLOG_DRAFT_CONFIRMATION_REQUIRED" });
      }
      const dryRun = request.body?.dry_run === true;
      const runtime = createRuntimeDependencies({ airtable: true, emailDraft: !dryRun });
      const result = await prepareExistingBacklogDrafts({
        config: runtime.config,
        data: runtime.airtable,
        claude: runtime.claude,
        groq: runtime.groq,
        emailQualityGate: runtime.emailQualityGate
      }, {
        limit: request.body?.limit,
        concurrency: request.body?.concurrency,
        dryRun
      });
      console.log(JSON.stringify({ event: "existing_backlog_drafts_completed", ...result, results: undefined }));
      return response.status(200).json(result);
    }
    if (request.method === "POST" && action === "cold_outreach_test") {
      if (request.body?.confirm !== "RUN_PAUSED_COLD_OUTREACH_TEST") {
        return response.status(400).json({ success: false, code: "COLD_OUTREACH_TEST_CONFIRMATION_REQUIRED" });
      }
      const limit = Math.max(1, Math.min(5, Number(request.body?.limit) || 3));
      const runtime = createRuntimeDependencies({
        airtable: true,
        millionVerifier: true,
        emailDraft: true,
        instantly: true
      });
      const mailboxState = await listReplyMailboxState({
        config: runtime.config,
        data: runtime.airtable,
        instantly: runtime.instantly
      });
      const selectedMailboxes = mailboxState.accounts.filter((account) => account.selected);
      if (!selectedMailboxes.length || selectedMailboxes.some((account) => account.status !== 2)) {
        return response.status(409).json({
          success: false,
          code: "COLD_OUTREACH_TEST_REQUIRES_PAUSED_MAILBOXES",
          details: "Every selected Instantly mailbox must be paused before a controlled queue test."
        });
      }
      const result = await runDailyColdOutreachBatch({
        config: runtime.config,
        data: runtime.airtable,
        millionVerifier: runtime.millionVerifier,
        claude: runtime.claude,
        groq: runtime.groq,
        emailQualityGate: runtime.emailQualityGate,
        instantly: runtime.instantly
      }, {
        dailyLimit: 100,
        runLimit: limit,
        verificationLimit: limit,
        verificationConcurrency: 2,
        draftConcurrency: 2,
        uploadConcurrency: 2
      });
      console.log(JSON.stringify({
        event: "paused_cold_outreach_test_completed",
        limit,
        verified: result.verification?.approved || 0,
        drafted: result.drafts?.drafted || 0,
        uploaded: result.upload?.uploaded || 0,
        draftErrors: result.drafts?.errors || 0,
        uploadErrors: result.upload?.failed || 0
      }));
      return response.status(200).json({ ...result, testLimit: limit, mailboxesPaused: true });
    }
    if (request.method === "POST" && action === "simulate_positive_reply_test") {
      if (request.body?.confirm !== "SIMULATE_POSITIVE_REPLY_TEST") {
        return response.status(400).json({ success: false, code: "SIMULATED_REPLY_CONFIRMATION_REQUIRED" });
      }
      const runtime = createRuntimeDependencies({
        airtable: true,
        firstSketch: true,
        vercelDelivery: true,
        notifications: true
      });
      if (!runtime.mail) return response.status(503).json({ success: false, code: "MAIL_RELAY_NOT_CONFIGURED" });
      const result = await simulatePositiveReplyTest({
        config: runtime.config,
        data: runtime.airtable,
        tavily: runtime.tavily,
        pexels: runtime.pexels,
        sketchBrief: runtime.sketchBrief,
        sketchHtml: runtime.sketchHtml,
        sketchAudit: runtime.sketchAudit,
        sketchVision: runtime.sketchVision,
        vercelDelivery: runtime.vercelDelivery,
        mail: runtime.mail
      }, { recordId: request.body?.record_id });
      console.log(JSON.stringify({ event: "positive_reply_dashboard_test_completed", ...result }));
      return response.status(200).json(result);
    }
    if (request.method === "GET" && action === "sketch_revision_status") {
      const recordId = text(request.query?.record_id);
      if (!/^rec[a-z0-9]{10,40}$/i.test(recordId)) {
        return response.status(400).json({ success: false, code: "INVALID_RECORD_ID" });
      }
      return response.status(200).json({ success: true, revision: await revisionStatus(revisionDatabase(), recordId) });
    }
    if (request.method === "POST" && action === "first_sketch_test") {
      if (request.body?.confirm !== "GENERATE_FIRST_SKETCH_TEST") {
        return response.status(400).json({ success: false, code: "FIRST_SKETCH_TEST_CONFIRMATION_REQUIRED" });
      }
      const recordId = text(request.body?.record_id);
      const runtime = createRuntimeDependencies({ airtable: true, firstSketch: true, vercelDelivery: true });
      let rawRecord = null;
      try {
        rawRecord = await runtime.airtable.getRecordFromTable(runtime.config.airtable.rawOutscraperTableId, recordId);
      } catch {}
      const result = rawRecord?.id
        ? await runRawFirstSketchTest({
            config: runtime.config,
            data: runtime.airtable,
            tavily: runtime.tavily,
            pexels: runtime.pexels,
            sketchBrief: runtime.sketchBrief,
            sketchHtml: runtime.sketchHtml,
            sketchAudit: runtime.sketchAudit,
            sketchVision: runtime.sketchVision,
            vercelDelivery: runtime.vercelDelivery
          }, { rawRecordId: recordId })
        : await runFirstSketch(recordId, {
            config: runtime.config,
            airtable: runtime.airtable,
            tavily: runtime.tavily,
            pexels: runtime.pexels,
            sketchBrief: runtime.sketchBrief,
            sketchHtml: runtime.sketchHtml,
            sketchAudit: runtime.sketchAudit,
            sketchVision: runtime.sketchVision,
            vercelDelivery: runtime.vercelDelivery,
            mail: null
          }, { testMode: true, skipEmail: true });
      console.log(JSON.stringify({ event: "first_sketch_dashboard_test_completed", ...result }));
      return response.status(200).json(result);
    }
    if (request.method === "POST" && action === "first_sketch_raw_test") {
      if (request.body?.confirm !== "GENERATE_RAW_FIRST_SKETCH_TEST") {
        return response.status(400).json({ success: false, code: "RAW_FIRST_SKETCH_TEST_CONFIRMATION_REQUIRED" });
      }
      const runtime = createRuntimeDependencies({ airtable: true, firstSketch: true, vercelDelivery: true });
      const result = await runRawFirstSketchTest({
        config: runtime.config,
        data: runtime.airtable,
        tavily: runtime.tavily,
        pexels: runtime.pexels,
        sketchBrief: runtime.sketchBrief,
        sketchHtml: runtime.sketchHtml,
        sketchAudit: runtime.sketchAudit,
        sketchVision: runtime.sketchVision,
        vercelDelivery: runtime.vercelDelivery
      }, { rawRecordId: request.body?.raw_record_id });
      console.log(JSON.stringify({ event: "raw_first_sketch_dashboard_test_completed", ...result }));
      return response.status(200).json(result);
    }
    if (request.method === "POST" && action === "first_sketch_local_test") {
      if (request.body?.confirm !== "GENERATE_FIRST_SKETCH_LOCAL_TEST") {
        return response.status(400).json({ success: false, code: "FIRST_SKETCH_LOCAL_TEST_CONFIRMATION_REQUIRED" });
      }
      const recordId = text(request.body?.record_id);
      const runtime = createRuntimeDependencies({ airtable: true, firstSketch: true });
      const result = await runFirstSketch(recordId, {
        config: runtime.config,
        airtable: runtime.airtable,
        tavily: runtime.tavily,
        pexels: runtime.pexels,
        sketchBrief: runtime.sketchBrief,
        sketchHtml: runtime.sketchHtml,
        sketchAudit: runtime.sketchAudit,
        sketchVision: runtime.sketchVision,
        mail: null
      }, { testMode: true, skipEmail: true, skipDeploy: true, includeHtml: true });
      console.log(JSON.stringify({
        event: "first_sketch_dashboard_local_test_completed",
        ...result,
        html: undefined
      }));
      return response.status(200).json(result);
    }
    if (request.method === "POST" && action === "verification_results") {
      const results = Array.isArray(request.body?.results) ? request.body.results : [];
      if (!results.length || results.length > 2000) return response.status(400).json({ success: false, code: "INVALID_RESULTS" });
      const result = await applyExternalVerificationResults(results, { config: dependencies.config, data });
      return response.status(200).json(result);
    }
    if (request.method === "POST" && action === "dedupe_unsent_leads") {
      const [rawRecords, threadRecords] = await Promise.all([
        data.listRecords(dependencies.config.airtable.rawOutscraperTableId, { fields: [
          "Email", "Place ID", "Business Name", "Website", "Source Run Name",
          "Source System", "Email Status", "Email Eligible"
        ] }),
        data.listRecords(dependencies.config.airtable.emailThreadsTableId, {
          fields: ["Business ID", "To Email"]
        })
      ]);
      const plan = planSafeUnsentLeadDedupe(rawRecords, threadRecords);
      if (request.body?.confirm !== "DELETE_SAFE_DUPLICATES") {
        return response.status(200).json({ success: true, dryRun: true, ...plan, deleteIds: undefined });
      }
      if (typeof data.deleteRecordsFromTable !== "function") {
        return response.status(503).json({ success: false, code: "POSTGRES_DELETE_REQUIRED" });
      }
      const deletedIds = await data.deleteRecordsFromTable(
        dependencies.config.airtable.rawOutscraperTableId,
        plan.deleteIds
      );
      return response.status(200).json({
        success: true,
        dryRun: false,
        scanned: plan.scanned,
        eligibleUnsent: plan.eligibleUnsent,
        duplicateGroups: plan.duplicateGroups,
        planned: plan.deleteIds.length,
        deleted: deletedIds.length,
        kept: plan.keepCount
      });
    }
    if (request.method === "POST" && action === "logout") {
      response.setHeader("Set-Cookie", `${COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`);
      return response.status(200).json({ success: true });
    }
    response.setHeader("Allow", "GET, POST");
    return response.status(405).json({ success: false, code: "METHOD_NOT_ALLOWED" });
  } catch (error) {
    console.error(JSON.stringify({
      event: "lead_dashboard_failed",
      code: error.code || "LEAD_DASHBOARD_FAILED",
      message: text(error.message).slice(0, 300)
    }));
    return response.status(500).json({
      success: false,
      code: error.code || "LEAD_DASHBOARD_FAILED",
      ...(new Set(["first_sketch_test", "first_sketch_raw_test", "first_sketch_local_test"]).has(action) ? {
        stage: error.stage || null,
        upstreamStatus: error.upstreamStatus || null,
        details: text(error.upstreamDetails || error.message).slice(0, 300),
        timings: error.timings || null
      } : {})
    });
  }
}
import { revisionDatabase, revisionStatus } from "./sketch-revision.js";
