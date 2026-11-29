import { legacyClaudePrompt, legacyGroqPrompt, modernClaudePrompt } from "./email-prompts.js";
import { emailExportEligibility } from "./lead-eligibility.js";

const rawFieldNames = [
  "First Name",
  "Last Name",
  "Full Name",
  "Business Name",
  "Website Generator",
  "About JSON",
  "Reviews Count",
  "Rating",
  "Website Description",
  "Category",
  "City",
  "Website",
  "Email",
  "Source System",
  "Email Eligible",
  "Email Validation Status",
  "Email Validation Provider",
  "Email Validation Checked At",
  "Email Catch All",
  "Email Disposable",
  "Email Risky",
  "Lead Decision"
];

function clean(value) {
  return String(value ?? "").trim();
}

export function isValidLeadEmail(value) {
  const email = clean(value).toLowerCase();
  return /^[^\s@/?#]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i.test(email);
}

export function leadFromEmailRecord(record) {
  const fields = record.fields || {};
  const firstName = clean(fields["First Name"]);
  const lastName = clean(fields["Last Name"]);
  return {
    recordId: record.id,
    firstName,
    lastName,
    fullName: clean(fields["Full Name"]) || [firstName, lastName].filter(Boolean).join(" "),
    businessName: clean(fields["Business Name"]),
    websiteGenerator: clean(fields["Website Generator"]),
    aboutJson: fields["About JSON"] ?? "",
    reviewsCount: fields["Reviews Count"] ?? "",
    rating: fields.Rating ?? "",
    websiteDescription: clean(fields["Website Description"]),
    category: clean(fields.Category),
    city: clean(fields.City),
    website: clean(fields.Website),
    email: clean(fields.Email).toLowerCase()
  };
}

export function normalizeEmailFlow(value) {
  return String(value || "").trim().toLowerCase() === "legacy" ? "legacy" : "v2";
}

function analysisFromGroq(output) {
  return {
    hook: clean(output?.hook),
    reputation: clean(output?.reputation ?? output?.reputation_comment),
    pain: clean(output?.pain ?? output?.platform_pain)
  };
}

function emailFromClaude(output) {
  const subject = clean(output?.subject);
  const body = clean(output?.body);
  if (!subject || !body) throw new Error("Claude did not return subject and body");
  return { subject, body };
}

async function writeEmailWithFallback(dependencies, prompt) {
  const writers = [
    dependencies.claude?.writeEmail && (() => dependencies.claude.writeEmail(prompt)),
    dependencies.groq?.writeEmail && (() => dependencies.groq.writeEmail(prompt))
  ].filter(Boolean);
  let lastError;
  for (const write of writers) {
    try {
      return await write();
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError) throw lastError;
  throw new Error("No email writer is configured");
}

export async function generateEmailForLead(dependencies, lead, flow = "v2") {
  const selectedFlow = normalizeEmailFlow(flow);
  if (selectedFlow === "legacy") {
    if (!dependencies.groq) throw new Error("Groq is required for the legacy email flow");
    const analysis = analysisFromGroq(await dependencies.groq.analyze(legacyGroqPrompt(lead)));
    return emailFromClaude(await writeEmailWithFallback(dependencies, legacyClaudePrompt(lead, analysis)));
  }
  return emailFromClaude(await writeEmailWithFallback(dependencies, modernClaudePrompt(lead)));
}

export async function evaluateEmailPromptBatch(dependencies, options = {}) {
  const limit = Math.max(1, Math.min(10, Number(options.limit) || 5));
  const offset = Math.max(0, Math.min(5000, Number(options.offset) || 0));
  const records = await dependencies.airtable.listRecords(
    dependencies.config.airtable.rawOutscraperTableId,
    { fields: rawFieldNames }
  );
  const seenEmails = new Set();
  const eligible = records
    .filter((record) => {
      const email = leadFromEmailRecord(record).email;
      if (!isValidLeadEmail(email) || seenEmails.has(email)) return false;
      if (!emailExportEligibility(record, { now: options.now }).eligible) return false;
      seenEmails.add(email);
      return true;
    })
    .sort((a, b) => String(a.createdTime || "").localeCompare(String(b.createdTime || "")));
  const selected = eligible.slice(offset, offset + limit);
  const results = await mapConcurrent(selected, 1, async (record) => {
    const lead = leadFromEmailRecord(record);
    try {
      const email = await generateEmailForLead(dependencies, lead, options.flow);
      return {
        status: "generated",
        recordId: record.id,
        businessName: lead.businessName,
        category: lead.category,
        city: lead.city,
        subject: email.subject,
        body: email.body
      };
    } catch (error) {
      return {
        status: "failed",
        recordId: record.id,
        businessName: lead.businessName,
        code: error.code || "EMAIL_PROMPT_EVAL_FAILED",
        upstreamStatus: error.upstreamStatus || null,
        message: clean(error.message).slice(0, 200)
      };
    }
  });
  return {
    success: true,
    offset,
    requested: limit,
    eligible: eligible.length,
    generated: results.filter((item) => item.status === "generated").length,
    failed: results.filter((item) => item.status === "failed").length,
    results
  };
}

function linkedIds(value) {
  if (Array.isArray(value)) return value.map(clean).filter((item) => item.startsWith("rec"));
  const normalized = clean(value);
  return normalized.startsWith("rec") ? [normalized] : [];
}

async function mapConcurrent(items, concurrency, mapper) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await mapper(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

async function ensureInstantlyLead(instantly, payload, email, campaign) {
  try {
    const created = await instantly.createLead(payload);
    if (created?.id) return created;
  } catch (error) {
    if (![400, 409].includes(error.upstreamStatus)) throw error;
  }
  const existing = await instantly.listLeads({ search: email, campaign });
  const lead = (existing.items || []).find((item) => clean(item.email).toLowerCase() === email);
  if (!lead?.id) throw new Error("Instantly did not return a lead ID");
  return lead;
}

function summaryMessage(results) {
  const exported = results.filter((item) => item.status === "exported");
  const failed = results.filter((item) => item.status === "failed");
  const deferred = results.filter((item) => item.status === "deferred");
  const names = exported.slice(0, 15).map((item) => `- ${item.businessName}`).join("\n");
  const omitted = exported.length > 15 ? `\n- ועוד ${exported.length - 15}` : "";
  const failureCounts = new Map();
  for (const item of failed) {
    const key = `${item.stage || "unknown"}/${item.code || "FAILED"}${item.upstreamStatus ? `/${item.upstreamStatus}` : ""}`;
    failureCounts.set(key, (failureCounts.get(key) || 0) + 1);
  }
  const failureDetails = [...failureCounts.entries()].slice(0, 5).map(([key, count]) => `- ${key}: ${count}`).join("\n");
  const stopped = deferred.length ? `\nנעצרו ויועברו לריצה הבאה: ${deferred.length}` : "";
  return `נטענו לידים ל-Instantly\nנטענו: ${exported.length}\nנכשלו: ${failed.length}${stopped}${names ? `\n${names}${omitted}` : ""}${failureDetails ? `\nסיבות:\n${failureDetails}` : ""}`;
}

function opensExportCircuit(stage, error) {
  if (stage === "instantly" && [402, 429].includes(error.upstreamStatus)) return true;
  return stage === "generate_email"
    && error.code === "GROQ_UPSTREAM_ERROR"
    && error.upstreamStatus === 429;
}

export async function processEmailExportBatch(dependencies, options = {}) {
  const { airtable, groq, claude, instantly, telegram, config } = dependencies;
  const threadFields = config.airtable.emailThreadFields;
  const maxRecords = Math.max(1, Math.min(
    config.emailExport.maxRecords,
    Number(options.maxRecords) || config.emailExport.maxRecords
  ));

  const threads = await airtable.listRecords(config.airtable.emailThreadsTableId, {
    fields: [threadFields.rawBusinessRecord, threadFields.recipientEmail, threadFields.status],
    returnFieldsByFieldId: true
  });
  const completed = new Set();
  const completedEmails = new Set();
  let rawLinkUsesArray = true;
  for (const thread of threads) {
    const value = thread.fields?.[threadFields.rawBusinessRecord];
    if (value !== undefined) rawLinkUsesArray = Array.isArray(value);
    if (["queued", "sent", "delivered", "replied"].includes(clean(thread.fields?.[threadFields.status]).toLowerCase())) {
      for (const id of linkedIds(value)) completed.add(id);
      const recipientEmail = clean(thread.fields?.[threadFields.recipientEmail]).toLowerCase();
      if (isValidLeadEmail(recipientEmail)) completedEmails.add(recipientEmail);
    }
  }

  const rawRecords = options.recordId
    ? [await airtable.getRecordFromTable(config.airtable.rawOutscraperTableId, options.recordId)]
    : await airtable.listRecords(config.airtable.rawOutscraperTableId, { fields: rawFieldNames });
  const candidates = [];
  const seenEmails = new Set(completedEmails);
  let skippedDuplicates = 0;
  let skippedUnverified = 0;
  for (const record of rawRecords
    .filter((item) => item?.id && !completed.has(item.id))
    .sort((a, b) => String(a.createdTime || "").localeCompare(String(b.createdTime || "")))) {
    const email = leadFromEmailRecord(record).email;
    if (!isValidLeadEmail(email)) continue;
    if (!emailExportEligibility(record, { now: options.now }).eligible) {
      skippedUnverified += 1;
      continue;
    }
    if (seenEmails.has(email)) {
      skippedDuplicates += 1;
      continue;
    }
    seenEmails.add(email);
    candidates.push(record);
    if (candidates.length >= maxRecords) break;
  }

  let circuit = null;
  const results = await mapConcurrent(candidates, options.concurrency || config.emailExport.concurrency, async (record) => {
    const lead = leadFromEmailRecord(record);
    if (circuit) {
      return {
        status: "deferred",
        recordId: record.id,
        businessName: lead.businessName,
        stage: circuit.stage,
        code: "UPSTREAM_CIRCUIT_OPEN",
        upstreamStatus: circuit.upstreamStatus,
        message: `Deferred after ${circuit.code}`
      };
    }
    let stage = "generate_email";
    try {
      const email = await generateEmailForLead({ groq, claude }, lead, options.flow);
      stage = "instantly";
      const instantLead = await ensureInstantlyLead(instantly, {
        campaign: config.emailExport.campaignId,
        email: lead.email,
        website: lead.website || null,
        last_name: lead.lastName || null,
        first_name: lead.firstName || null,
        company_name: lead.businessName || null,
        custom_variables: {
          city: lead.city,
          subject: email.subject,
          emailBody: email.body,
          businessId: record.id,
          airtableRecordId: record.id,
          websiteGenerator: lead.websiteGenerator
        },
        skip_if_in_workspace: true,
        skip_if_in_campaign: true,
        verify_leads_on_import: false
      }, lead.email, config.emailExport.campaignId);

      if (!completed.has(record.id)) {
        stage = "airtable_thread";
        await airtable.createRecord(config.airtable.emailThreadsTableId, {
          [threadFields.subject]: email.subject,
          [threadFields.body]: email.body,
          [threadFields.direction]: "outgoing",
          [threadFields.contactName]: lead.fullName,
          [threadFields.sender]: config.emailExport.senderLabel,
          [threadFields.rawBusinessRecord]: rawLinkUsesArray ? [record.id] : record.id,
          "Queued At": new Date().toISOString(),
          [threadFields.instantlyLeadId]: instantLead.id,
          [threadFields.businessName]: lead.businessName,
          [threadFields.recipientEmail]: lead.email,
          [threadFields.status]: "queued",
          [threadFields.searchText]: `${email.body}${email.subject}`
        });
        completed.add(record.id);
      }
      return {
        status: "exported",
        recordId: record.id,
        instantlyLeadId: instantLead.id,
        businessName: lead.businessName,
        subject: email.subject
      };
    } catch (error) {
      if (opensExportCircuit(stage, error)) {
        circuit = {
          stage,
          code: error.code || "UPSTREAM_LIMIT",
          upstreamStatus: error.upstreamStatus || null
        };
      }
      return {
        status: "failed",
        recordId: record.id,
        businessName: lead.businessName,
        stage,
        code: error.code || "EMAIL_EXPORT_FAILED",
        upstreamStatus: error.upstreamStatus || null,
        message: clean(error.message).slice(0, 240)
      };
    }
  });

  if (options.notify !== false && results.length) {
    await telegram?.send(summaryMessage(results)).catch(() => undefined);
  }
  return {
    success: true,
    flow: normalizeEmailFlow(options.flow),
    candidates: candidates.length,
    exported: results.filter((item) => item.status === "exported").length,
    skipped: skippedDuplicates + skippedUnverified + results.filter((item) => item.status === "skipped").length,
    skippedUnverified,
    failed: results.filter((item) => item.status === "failed").length,
    deferred: results.filter((item) => item.status === "deferred").length,
    stoppedBy: circuit,
    results
  };
}

export function isLocalNoon(date, timeZone = "Asia/Jerusalem") {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "2-digit",
    hourCycle: "h23"
  }).format(date) === "12";
}
