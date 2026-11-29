import { legacyClaudePrompt, legacyGroqPrompt, modernClaudePrompt, safeBusinessName, safeContactFirstName } from "./email-prompts.js";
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

function qualityError(reasons) {
  const error = new Error(`Email quality check rejected the draft: ${reasons.join(", ")}`);
  error.code = "EMAIL_QUALITY_REJECTED";
  return error;
}

function wordCount(input) {
  return clean(input).split(/\s+/).filter(Boolean).length;
}

function businessReference(name) {
  return safeBusinessName(name)
    .replace(/,?\s+(llc|l\.l\.c\.|inc\.?|corp\.?|corporation|ltd\.?|pllc)\s*$/i, "")
    .trim();
}

export function validateModernEmail(output, lead) {
  const subject = clean(output?.subject);
  const body = clean(output?.body);
  const reasons = [];
  const paragraphs = body.split(/\n+/).map(clean).filter(Boolean);
  const contactName = safeContactFirstName(lead?.firstName);
  const expectedGreeting = contactName ? `Hi ${contactName},` : "Hi,";
  const reference = businessReference(lead?.businessName);
  const banned = /\b(?:no cost|no obligation|free|vibe|before you decide|feels? right|if it is useful|if it’s useful|i'd love to|i’ve been thinking about|i've been thinking about|using public information|i came across|i noticed|crystal clear|live sketch|contact info|makes? it easy to find|makes? finding|appointment slot|exceptional|trusted|best|top[- ]rated|leading|premier|award[- ]winning|cash rewards?|coupon|discount|grant|government program|public program|charity|community initiative|complimentary)\b/i;
  const allowedQuestions = new Set([
    "want me to send it over?",
    "would you like me to send it?",
    "open to seeing it?",
    "should i send it over?"
  ]);
  const completedSketch = /\b(?:i(?:'ve|’ve| have)?\s+(?:already\s+)?(?:went ahead and\s+)?(?:put together|made|created|sketched|drafted)|have\s+(?:already\s+)?(?:put together|made|created|sketched|drafted)|i\s+took the liberty of\s+(?:putting together|making|creating|sketching|drafting))\s+(?:a\s+)?(?:new\s+)?(?:homepage|website|site)\s+(?:sketch|draft|concept|mockup)\b/i;
  const futureSketch = /\bi\s+(?:can|could|would|want to|'d like to|’d like to)\s+(?:sketch|create|make|draft|put together)\b/i;
  const commercialContext = /\bi\s+(?:build|design|create)\s+[^.!?\n]{0,45}\b(?:websites|sites)\s+for\s+(?:local|small)\s+(?:businesses|contractors|service businesses|professional firms)\b/i;

  if (wordCount(subject) < 2 || wordCount(subject) > 5) reasons.push("subject length");
  if (/\b(?:free|offer|proposal|opportunity)\b/i.test(subject)) reasons.push("salesy subject");
  if (wordCount(body) < 30 || wordCount(body) > 52) reasons.push("body length");
  if (paragraphs.length !== 2) reasons.push("paragraph structure");
  if (!body.startsWith(expectedGreeting)) reasons.push("greeting");
  if (reference && !body.toLowerCase().includes(reference.toLowerCase())) reasons.push("business reference");
  if (reference && body.toLowerCase().split(reference.toLowerCase()).length > 2) reasons.push("repeated business reference");
  if (paragraphs[0] && !/[.!]$/.test(paragraphs[0])) reasons.push("first sentence");
  if (paragraphs[1] && !allowedQuestions.has(paragraphs[1].toLowerCase())) reasons.push("permission question");
  if (!completedSketch.test(body)) reasons.push("completed sketch claim");
  if (futureSketch.test(body)) reasons.push("future sketch offer");
  if (!commercialContext.test(body)) reasons.push("commercial context");
  if ((body.match(/\?/g) || []).length !== 1) reasons.push("question count");
  if (banned.test(body)) reasons.push("banned phrasing");
  if (/[—–]/.test(`${subject} ${body}`)) reasons.push("long dash");
  if (/\bcan i show you it\b/i.test(body)) reasons.push("unnatural phrasing");
  return { valid: reasons.length === 0, reasons };
}

async function writeEmailWithFallback(dependencies, prompt, qualityLead = null) {
  const writers = [
    dependencies.claude?.writeEmail && ((activePrompt) => dependencies.claude.writeEmail(activePrompt)),
    dependencies.groq?.writeEmail && ((activePrompt) => dependencies.groq.writeEmail(activePrompt))
  ].filter(Boolean);
  let lastError;
  for (const initialWrite of writers) {
    let activePrompt = prompt;
    const attempts = dependencies.emailQualityGate && qualityLead ? 2 : 1;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      let output;
      try {
        output = await initialWrite(activePrompt);
      } catch (error) {
        lastError = error;
        break;
      }
      if (!dependencies.emailQualityGate || !qualityLead) return output;
      const check = validateModernEmail(output, qualityLead);
      if (check.valid) return output;
      lastError = qualityError(check.reasons);
      lastError.rejectedOutput = output;
      activePrompt = {
        ...prompt,
        user: `${prompt.user}\n\nThe previous draft was rejected by the quality check for: ${check.reasons.join(", ")}. Write a new draft that fixes every issue. Do not repeat the rejected wording.`
      };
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
  return emailFromClaude(await writeEmailWithFallback(dependencies, modernClaudePrompt(lead), lead));
}

export async function evaluateEmailPromptBatch(dependencies, options = {}) {
  const limit = Math.max(1, Math.min(10, Number(options.limit) || 5));
  const offset = Math.max(0, Math.min(5000, Number(options.offset) || 0));
  const records = await dependencies.airtable.listRecords(dependencies.config.airtable.rawOutscraperTableId, { fields: rawFieldNames });
  const seenEmails = new Set();
  const eligible = records.filter((record) => {
    const email = leadFromEmailRecord(record).email;
    if (!isValidLeadEmail(email) || seenEmails.has(email)) return false;
    if (!emailExportEligibility(record, { now: options.now }).eligible) return false;
    seenEmails.add(email);
    return true;
  }).sort((a, b) => String(a.createdTime || "").localeCompare(String(b.createdTime || "")));
  const results = await mapConcurrent(eligible.slice(offset, offset + limit), 1, async (record) => {
    const lead = leadFromEmailRecord(record);
    try {
      const email = await generateEmailForLead(dependencies, lead, options.flow);
      return { status: "generated", businessName: lead.businessName, category: lead.category, city: lead.city, ...email };
    } catch (error) {
      return { status: "failed", businessName: lead.businessName, subject: error.rejectedOutput?.subject, body: error.rejectedOutput?.body, code: error.code || "EMAIL_PROMPT_EVAL_FAILED", message: clean(error.message).slice(0, 200) };
    }
  });
  return { success: true, offset, requested: limit, eligible: eligible.length, generated: results.filter((item) => item.status === "generated").length, failed: results.filter((item) => item.status === "failed").length, results };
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
