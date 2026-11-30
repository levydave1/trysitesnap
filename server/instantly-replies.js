import { timingSafeEqual } from "node:crypto";
import { readReplyMailboxSettings } from "./instantly-mailboxes.js";

function text(value) {
  return String(value ?? "").trim();
}

function lower(value) {
  return text(value).toLowerCase();
}

function safeEqual(left, right) {
  const a = Buffer.from(text(left));
  const b = Buffer.from(text(right));
  return a.length === b.length && timingSafeEqual(a, b);
}

export function authorizedInstantlyWebhook(request, secret = process.env.INSTANTLY_WEBHOOK_SECRET) {
  return Boolean(text(secret)) && safeEqual(request.headers?.authorization, `Bearer ${text(secret)}`);
}

function plainText(payload) {
  const plain = text(payload.reply_text || payload.reply_text_snippet || payload.email_text);
  if (plain) return plain;
  return text(payload.reply_html || payload.email_html)
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
}

export function classifyInstantlyReply(payload) {
  const eventType = lower(payload?.event_type);
  const body = plainText(payload);
  const sample = `${text(payload?.reply_subject)}\n${body}`.toLowerCase();
  if (eventType === "auto_reply_received" || /\b(out of (?:the )?office|automatic reply|auto[- ]?reply|away from (?:the )?office|vacation responder)\b/i.test(sample)) {
    return { classification: "filtered", reason: "auto_reply", positive: false };
  }
  if (/\b(mail delivery|delivery status notification|undeliverable|mailer-daemon|postmaster|address not found|message blocked)\b/i.test(sample)) {
    return { classification: "filtered", reason: "bounce", positive: false };
  }
  if (/\b(unsubscribe|remove me|stop emailing|do not (?:email|contact)|not interested|no thanks|wrong person)\b/i.test(sample)) {
    return { classification: "negative", reason: "negative_or_unsubscribe", positive: false };
  }
  if (/^(?:yes|sure|please|ok(?:ay)?|absolutely|sounds good|go ahead)\b/i.test(body)
    || /\b(send (?:it|the (?:sketch|draft|preview))|show me|i(?:'d| would) like to see|interested in seeing|open to seeing|let(?:'s| us) see)\b/i.test(body)) {
    return { classification: "positive", reason: "positive_intent", positive: true };
  }
  return { classification: "manual_review", reason: "ambiguous_reply", positive: false };
}

function linkedId(value) {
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

function newest(records) {
  return [...records].sort((a, b) => String(b.createdTime || "").localeCompare(String(a.createdTime || "")))[0] || null;
}

export async function processInstantlyReply(payload, dependencies) {
  if (lower(payload?.event_type) !== "reply_received") {
    return { success: true, ignored: true, reason: "unsupported_event" };
  }
  const mailbox = lower(payload.email_account);
  const leadEmail = lower(payload.lead_email);
  const messageId = text(payload.email_id);
  if (!mailbox || !leadEmail || !messageId) {
    const error = new Error("Instantly reply payload is missing required fields");
    error.code = "INVALID_INSTANTLY_REPLY";
    error.status = 400;
    throw error;
  }
  const mailboxSettings = dependencies.mailboxSettings
    || await readReplyMailboxSettings(dependencies.data, dependencies.config);
  if (!mailboxSettings.enabled.includes(mailbox)) {
    return { success: true, ignored: true, reason: "mailbox_not_enabled", mailbox };
  }

  const rawTableId = dependencies.config.airtable.rawOutscraperTableId;
  const threadTableId = dependencies.config.airtable.emailThreadsTableId;
  const jobTableId = dependencies.config.airtable.tableId;
  const [rawRecords, threadRecords, generationRecords] = await Promise.all([
    dependencies.data.listRecords(rawTableId, { fields: ["Business Name", "Email", "Source System", "Cold Outreach Queue"] }),
    dependencies.data.listRecords(threadTableId, { fields: [
      "Business ID", "Business Name", "To Email", "Reply Status", "Instantly Email ID", "Instantly Reply Email ID"
    ] }),
    dependencies.data.listRecords(jobTableId, { fields: [
      "Business ID", "Delivery Channel", "Instantly Reply Email ID", "Sketch Delivery Status"
    ] })
  ]);
  const lead = rawRecords.find((record) => lower(record.fields?.Email) === leadEmail) || null;
  const outgoing = newest(threadRecords.filter((record) =>
    lower(record.fields?.["To Email"]) === leadEmail
    && ["queued", "sent", "delivered", "replied"].includes(lower(record.fields?.["Reply Status"]))
  ));
  const businessId = lead?.id || linkedId(outgoing?.fields?.["Business ID"]);
  const businessName = text(lead?.fields?.["Business Name"] || outgoing?.fields?.["Business Name"]);
  const classification = classifyInstantlyReply(payload);
  const duplicate = threadRecords.find((record) => text(record.fields?.["Instantly Reply Email ID"]) === messageId);
  if (duplicate) return { success: true, duplicate: true, classification: text(duplicate.fields?.Classification) };

  const incoming = await dependencies.data.createRecord(threadTableId, {
    "Direction": "incoming",
    "Business ID": businessId ? [businessId] : [],
    "Business Name": businessName,
    "From Email": leadEmail,
    "To Email": mailbox,
    "Subject": text(payload.reply_subject),
    "Body": plainText(payload),
    "Reply Status": classification.classification,
    "Classification": classification.classification,
    "Classification Reason": classification.reason,
    "Instantly Reply Email ID": messageId,
    "Instantly Thread URL": text(payload.unibox_url),
    "Received At": text(payload.timestamp) || new Date().toISOString(),
    "Raw Event JSON": JSON.stringify(payload).slice(0, 12000)
  });

  if (lead) {
    await dependencies.data.updateRecordInTable(rawTableId, lead.id, {
      "Reply Received At": text(payload.timestamp) || new Date().toISOString(),
      "Reply Classification": classification.classification,
      "Cold Outreach Queue": classification.positive ? "reply_positive" : classification.classification
    });
  }
  if (!classification.positive || !businessId) {
    return {
      success: true,
      incomingThreadId: incoming.id,
      classification: classification.classification,
      sketchQueued: false
    };
  }

  const existingJob = generationRecords.find((record) =>
    text(record.fields?.["Instantly Reply Email ID"]) === messageId
    || (linkedId(record.fields?.["Business ID"]) === businessId
      && lower(record.fields?.["Delivery Channel"]) === "instantly_reply"
      && lower(record.fields?.["Sketch Delivery Status"]) !== "sent")
  );
  if (existingJob) {
    return {
      success: true,
      incomingThreadId: incoming.id,
      classification: "positive",
      sketchQueued: true,
      duplicateJob: true,
      generationRecordId: existingJob.id
    };
  }
  const generation = await dependencies.data.createRecord(jobTableId, {
    "Business ID": businessId,
    "Business Name": businessName,
    "Customer Email": leadEmail,
    "Generation Status": "NEW - Reply Received",
    "Delivery Channel": "instantly_reply",
    "Instantly Reply Email ID": messageId,
    "Reply Mailbox": mailbox,
    "Source Email Thread ID": incoming.id,
    "Sketch Delivery Status": "pending",
    "Reply Received At": text(payload.timestamp) || new Date().toISOString()
  });
  return {
    success: true,
    incomingThreadId: incoming.id,
    classification: "positive",
    sketchQueued: true,
    generationRecordId: generation.id
  };
}
