import assert from "node:assert/strict";
import { test } from "node:test";
import { createClaudeClient, createClaudeTextClient, createGroqClient, createGroqTextClient, createInstantlyClient } from "../server/clients.js";
import {
  generateEmailForLead,
  deterministicModernEmail,
  processEmailExportBatch,
  isLocalNoon,
  isValidLeadEmail,
  validateModernEmail
} from "../server/email-export.js";
import { sendEmailPreviewTests } from "../server/email-preview-test.js";
import { modernClaudePrompt, safeBusinessName, safeContactFirstName, safeServiceDetail } from "../server/email-prompts.js";
import { config } from "../server/config.js";

const verifiedOutscraper = {
  "Source System": "outscraper",
  "Email Validation Status": "GOOD",
  "Email Validation Provider": "millionverifier",
  "Email Validation Checked At": "2026-11-28T10:00:00.000Z",
  "Email Catch All": "no",
  "Email Disposable": "no",
  "Email Risky": "no"
};

test("02 direct AI clients request the configured models and parse JSON", async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), options, body: JSON.parse(options.body) });
    if (String(url).includes("api.groq.com")) {
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"hook":"specific detail","reputation":"","pain":"old site"}' } }] }), { status: 200 });
    }
    return new Response(JSON.stringify({ content: [{ type: "text", text: '{"subject":"Quick idea","body":"Hi Sam — want to see the homepage draft?"}' }] }), { status: 200 });
  };
  const groq = createGroqClient({ apiKey: "groq-secret", model: "groq-test", timeoutMs: 1000, fetchImpl });
  const claude = createClaudeClient({ apiKey: "claude-secret", model: "claude-test", timeoutMs: 1000, fetchImpl });
  assert.equal((await groq.analyze({ system: "system", user: "user" })).hook, "specific detail");
  assert.equal((await claude.writeEmail({ system: "system", user: "user" })).subject, "Quick idea");
  assert.equal(calls[0].url, "https://api.groq.com/openai/v1/chat/completions");
  assert.equal(calls[0].options.headers.Authorization, "Bearer groq-secret");
  assert.equal(calls[1].body.model, "claude-test");
  assert.deepEqual(calls[1].body.output_config.format.schema.required, ["subject", "body"]);
});

test("02 Instantly client uses API v2 with bearer authentication", async () => {
  const calls = [];
  const client = createInstantlyClient({ apiKey: "instantly-secret", timeoutMs: 1000, fetchImpl: async (url, options) => {
    calls.push({ url: String(url), options, body: JSON.parse(options.body) });
    return new Response(JSON.stringify(String(url).endsWith("/list") ? { items: [] } : { id: "lead-test" }), { status: 200 });
  } });
  assert.equal((await client.createLead({ email: "lead@example.com", verify_leads_on_import: true })).id, "lead-test");
  await client.listLeads({ search: "lead@example.com" });
  assert.equal(calls[0].url, "https://api.instantly.ai/api/v2/leads");
  assert.equal(calls[1].url, "https://api.instantly.ai/api/v2/leads/list");
  assert.equal(calls[0].options.headers.Authorization, "Bearer instantly-secret");
  assert.equal(JSON.parse(calls[0].options.body).verify_leads_on_import, false);
});

test("Instantly client supports reply mailboxes, webhooks and threaded replies", async () => {
  const calls = [];
  const client = createInstantlyClient({
    apiKey: "instantly-secret",
    timeoutMs: 1000,
    async fetchImpl(url, options) {
      calls.push({ url: String(url), options, body: options.body ? JSON.parse(options.body) : null });
      return new Response(JSON.stringify({ items: [], id: "created-1" }), { status: 200 });
    }
  });
  await client.listAccounts();
  await client.listWebhooks({ event_type: "reply_received" });
  await client.createWebhook({ target_hook_url: "https://example.com/hook", event_type: "reply_received" });
  await client.listEmails({ lead: "owner@example.com", email_type: "received" });
  await client.replyToEmail({ reply_to_uuid: "email-1", eaccount: "office@example.com", subject: "Sketch", body: { text: "Ready", html: "<p>Ready</p>" } });
  assert.match(calls[0].url, /\/api\/v2\/accounts\?limit=100$/);
  assert.match(calls[1].url, /event_type=reply_received/);
  assert.equal(calls[2].body.event_type, "reply_received");
  assert.match(calls[3].url, /email_type=received/);
  assert.equal(calls[4].url, "https://api.instantly.ai/api/v2/emails/reply");
  assert.equal(calls[4].body.reply_to_uuid, "email-1");
});

test("02 Groq client requests JSON and validates subject and body", async () => {
  let call;
  const client = createGroqClient({
    apiKey: "groq-secret",
    model: "openai/gpt-oss-20b",
    timeoutMs: 1000,
    async fetchImpl(url, options) {
      call = { url: String(url), options, body: JSON.parse(options.body) };
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"subject":"Idea","body":"Short message"}' } }] }), { status: 200 });
    }
  });
  assert.deepEqual(await client.writeEmail({ system: "system", user: "user" }), { subject: "Idea", body: "Short message" });
  assert.equal(call.url, "https://api.groq.com/openai/v1/chat/completions");
  assert.equal(call.options.headers.Authorization, "Bearer groq-secret");
  assert.deepEqual(call.body.response_format, { type: "json_object" });
  assert.equal(call.body.reasoning_effort, "low");
  assert.equal(call.body.include_reasoning, false);
});

test("02 Groq retries a rejected structured email once", async () => {
  let calls = 0;
  const client = createGroqClient({
    apiKey: "groq-secret",
    model: "openai/gpt-oss-20b",
    timeoutMs: 1000,
    async fetchImpl() {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ error: { message: "Failed to validate JSON. See failed_generation." } }), { status: 400 });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"subject":"Quick thought","body":"Short message"}' } }] }), { status: 200 });
    }
  });
  assert.equal((await client.writeEmail({ system: "system", user: "user" })).subject, "Quick thought");
  assert.equal(calls, 2);
});

test("04 Groq text client supports JSON briefs and full HTML output", async () => {
  const calls = [];
  const client = createGroqTextClient({
    apiKey: "groq-secret",
    model: "openai/gpt-oss-20b",
    timeoutMs: 1000,
    async fetchImpl(url, options) {
      calls.push({ url: String(url), options, body: JSON.parse(options.body) });
      return new Response(JSON.stringify({ choices: [{ message: { content: calls.length === 1 ? '{"sections":[]}' : "<!doctype html><html></html>" } }] }), { status: 200 });
    }
  });
  assert.equal(await client.generate({ system: "brief", user: "facts", json: true }), '{"sections":[]}');
  assert.equal(await client.generate({ system: "audit", user: "html", maxTokens: 24000 }), "<!doctype html><html></html>");
  assert.deepEqual(calls[0].body.response_format, { type: "json_object" });
  assert.equal(calls[1].body.max_completion_tokens, 24000);
  assert.equal(calls[1].body.response_format, undefined);
});

test("04 Claude text client omits deprecated temperature for Claude 5 models", async () => {
  const calls = [];
  const fetchImpl = async (_url, options) => {
    calls.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ content: [{ type: "text", text: "OK" }] }), { status: 200 });
  };
  const haiku = createClaudeTextClient({ apiKey: "claude-secret", model: "claude-haiku-5-5", timeoutMs: 1000, fetchImpl });
  const sonnet = createClaudeTextClient({ apiKey: "claude-secret", model: "claude-sonnet-4-6", timeoutMs: 1000, fetchImpl });

  assert.equal(await haiku.generate({ system: "audit", user: "html", temperature: 0.1 }), "OK");
  assert.equal(await sonnet.generate({ system: "html", user: "brief", temperature: 0.4 }), "OK");
  assert.equal(calls[0].temperature, undefined);
  assert.equal(calls[1].temperature, 0.4);
});

test("02 v2 uses one Claude call while legacy uses Groq analysis then Claude", async () => {
  const calls = [];
  const lead = {
    firstName: "Ryan",
    businessName: "Aaron Overhead Doors",
    category: "Garage door supplier",
    city: "Buford",
    websiteDescription: "Garage door repair, installation and free quotes",
    website: "https://example.com"
  };
  const dependencies = {
    groq: {
      async analyze(prompt) { calls.push(["groq", prompt]); return { hook: "repair and installation" }; },
      async writeEmail(prompt) { calls.push(["groq-writer", prompt]); return { subject: "Fallback", body: "Fallback" }; }
    },
    claude: { async writeEmail(prompt) { calls.push(["claude", prompt]); return { subject: "Aaron homepage idea", body: "Ryan — I drafted a homepage concept for Aaron Overhead Doors using public information. It puts repair and installation up front and makes the next step easier for homeowners. Want me to send the preview?" }; } }
  };

  await generateEmailForLead(dependencies, lead, "v2");
  assert.deepEqual(calls.map(([service]) => service), ["claude"]);
  assert.match(calls[0][1].system, /No hype.*pricing/i);
  assert.match(calls[0][1].user, /Garage door repair, installation and free quotes/);

  calls.length = 0;
  await generateEmailForLead(dependencies, lead, "legacy");
  assert.deepEqual(calls.map(([service]) => service), ["groq", "claude"]);
});

test("02 falls back to Groq when Claude cannot generate the email", async () => {
  const calls = [];
  const result = await generateEmailForLead({
    claude: { async writeEmail() { calls.push("claude"); throw Object.assign(new Error("credits"), { code: "CLAUDE_UPSTREAM_ERROR", upstreamStatus: 400 }); } },
    groq: { async writeEmail(prompt) { calls.push(["groq", prompt]); return { subject: "Homepage concept", body: "Hi — I can prepare a homepage concept using public information. It can make the next step clearer. Preparing and viewing the concept is free, with no obligation. Would you like me to put it together?" }; } }
  }, { businessName: "Avalon Group Realty", city: "St Petersburg" }, "v2");

  assert.deepEqual(calls.map((item) => Array.isArray(item) ? item[0] : item), ["claude", "groq"]);
  assert.equal(result.subject, "Homepage concept");
  assert.match(result.body, /free, with no obligation/);
});

test("02 fails closed when both writing providers are out of credit", async () => {
  const unavailable = async () => { throw Object.assign(new Error("credits"), { code: "WRITER_UPSTREAM_ERROR", upstreamStatus: 402 }); };
  await assert.rejects(() => generateEmailForLead({
    claude: { writeEmail: unavailable },
    groq: { writeEmail: unavailable }
  }, { businessName: "Avalon Group Realty", firstName: "", city: "St Petersburg" }, "v2"), (error) => {
    assert.equal(error.code, "WRITER_UPSTREAM_ERROR");
    assert.equal(error.upstreamStatus, 402);
    return true;
  });
});

test("02 v2 prompt stays grounded and promises a sketch only after a reply", () => {
  const prompt = modernClaudePrompt({
    firstName: "Monica",
    businessName: "Cashdan & Kane",
    category: "Law firm",
    city: "Washington",
    websiteDescription: "Family and employment law services",
    website: "https://example.com"
  });
  assert.match(prompt.user, /Family and employment law services/);
  assert.match(prompt.system, /prepare a tailored homepage sketch after they reply/i);
  assert.match(prompt.system, /Never claim that a sketch.*already exists/i);
  assert.match(prompt.system, /Never turn it into an invented vibe/i);
  assert.match(prompt.system, /at no cost and carries no obligation/i);
  assert.match(prompt.system, /Never imply that the sketch or finished website is a grant/i);
  assert.match(prompt.system, /No hype.*pricing/i);
  assert.match(prompt.system, /30 to 52 words/);
  assert.match(prompt.system, /build fast, modern websites for local businesses/i);
  assert.match(prompt.system, /Never use "free", "offer", "proposal", "opportunity"/);
  assert.match(prompt.system, /Mention the business name once/);
});

test("02 v2 prompt rejects operational and demographic metadata as personalization", () => {
  assert.equal(safeServiceDetail("Wheelchair accessible parking lot; Latino-owned"), "");
  assert.equal(safeServiceDetail("Family and employment law services"), "Family and employment law services");
  const prompt = modernClaudePrompt({
    businessName: "Monarch Gardens",
    category: "Landscaper",
    city: "Longmont",
    websiteDescription: "Wheelchair accessible parking lot"
  });
  assert.match(prompt.user, /Service\/category: Landscaper/);
  assert.doesNotMatch(prompt.user, /wheelchair/i);
});

test("02 v2 prompt removes titles, malformed business suffixes, and biography details", () => {
  assert.equal(safeContactFirstName("Dr."), "");
  assert.equal(safeContactFirstName("Cleo"), "Cleo");
  assert.equal(safeBusinessName("Master Locksmith Inc | Locksmith Miami"), "Master Locksmith Inc");
  assert.equal(safeServiceDetail("Dr. Austin studied biology at Missouri State University"), "");
  assert.equal(safeServiceDetail("Find our contact info on Wendover Avenue"), "");
  assert.equal(safeServiceDetail("Exceptional roofing with a $250 Cash Rewards program"), "");
  const prompt = modernClaudePrompt({
    firstName: "Dr.",
    businessName: "Master Locksmith Inc | Locksmith Miami",
    category: "Locksmith",
    websiteDescription: "Graduated with a biology degree"
  });
  assert.match(prompt.user, /Contact first name:\s*\n/);
  assert.match(prompt.user, /Business: Master Locksmith Inc/);
  assert.doesNotMatch(prompt.user, /biology|degree|Locksmith Miami/);
});

test("02 v2 quality gate rejects templated language and retries the same writer", async () => {
  const lead = { firstName: "Cleo", businessName: "IV Nails", category: "Nail salon", city: "Warner Robins" };
  const rejected = {
    subject: "IV Nails website",
    body: "Hi Cleo — I can sketch a homepage direction for IV Nails that highlights your nail services and makes booking easy.\n\nMay I send you a quick sketch?"
  };
  assert.deepEqual(validateModernEmail(rejected, lead), {
    valid: false,
    reasons: ["body length", "greeting", "permission question", "no-cost wording", "commercial context", "long dash"]
  });
  const prompts = [];
  const accepted = {
    subject: "IV Nails website",
    body: "Hi Cleo, I build fast, modern websites for local businesses. If you're interested, I can prepare a homepage sketch for IV Nails focused on nail services, at no cost and with no obligation.\n\nWould you like me to make it?"
  };
  const result = await generateEmailForLead({
    emailQualityGate: true,
    claude: {
      async writeEmail(prompt) {
        prompts.push(prompt);
        return prompts.length === 1 ? rejected : accepted;
      }
    }
  }, lead, "v2");
  assert.deepEqual(result, accepted);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1].user, /rejected by the quality check/i);
});

test("02 deterministic fallback stays concise, honest and quality-gated", () => {
  const lead = { firstName: "Sam", businessName: "Acme Roofing LLC", category: "Roofing contractor" };
  const email = deterministicModernEmail(lead);
  assert.equal(email.subject, "Acme Roofing homepage");
  assert.deepEqual(validateModernEmail(email, lead), { valid: true, reasons: [] });
  assert.match(email.body, /at no cost and with no obligation/i);
  assert.doesNotMatch(email.body, /already|free/i);
  assert.equal(deterministicModernEmail({ businessName: "Custom Exteriors and Design, LLC" }).subject, "Custom Exteriors homepage");
});

test("02 preview tests always redirect three generated emails to the approved inbox", async () => {
  const sends = [];
  const prompts = [];
  const records = new Map([
    ["recAAAAAAAAAAAAAA", { id: "recAAAAAAAAAAAAAA", fields: { "First Name": "Ryan", "Business Name": "Aaron Overhead Doors", Category: "Garage doors", City: "Buford", Email: "customer-one@example.com" } }],
    ["recBBBBBBBBBBBBBB", { id: "recBBBBBBBBBBBBBB", fields: { "First Name": "Monica", "Business Name": "Cashdan & Kane", Category: "Law firm", City: "Washington", Email: "customer-two@example.com" } }],
    ["recCCCCCCCCCCCCCC", { id: "recCCCCCCCCCCCCCC", fields: { "Business Name": "Buttermore and Foltz", Category: "Law firm", City: "Kansas City", Email: "customer-three@example.com" } }]
  ]);
  const result = await sendEmailPreviewTests({
    config,
    airtable: { async getRecordFromTable(tableId, id) { assert.equal(tableId, config.airtable.rawOutscraperTableId); return records.get(id); } },
    claude: { async writeEmail(prompt) { prompts.push(prompt); return { subject: "Homepage preview", body: "I drafted a tailored homepage concept using public information. It gives the main services a clearer hierarchy and makes the next step easier for a first-time visitor. Want me to send the preview?" }; } },
    mail: { async send(message) { sends.push(message); } }
  }, { recordIds: [...records.keys()], flow: "v2" });

  assert.equal(result.sent, 3);
  assert.equal(prompts.length, 3);
  assert.equal(sends.length, 3);
  assert.ok(sends.every((message) => message.to === config.emailExport.testRecipient));
  assert.ok(sends.every((message) => !/customer-(?:one|two|three)@example\.com/.test(JSON.stringify(message))));
  assert.deepEqual(result.results.map((item) => item.businessName), ["Aaron Overhead Doors", "Cashdan & Kane", "Buttermore and Foltz"]);
});

test("02 exports only undocumented raw leads and records the Instantly result", async () => {
  const writes = [];
  const instantPayloads = [];
  const messages = [];
  const tf = config.airtable.emailThreadFields;
  const result = await processEmailExportBatch({
    config,
    airtable: {
      async listRecords(tableId) {
        if (tableId === config.airtable.emailThreadsTableId) {
          return [{ fields: { [tf.rawBusinessRecord]: ["recAlreadyExported"], [tf.status]: "sent" } }];
        }
        return [
          { id: "recAlreadyExported", createdTime: "2026-07-01T10:00:00Z", fields: { Email: "old@example.com" } },
          { id: "recNewExportLead", createdTime: "2026-07-02T10:00:00Z", fields: {
            ...verifiedOutscraper,
            "First Name": "Sam",
            "Last Name": "Owner",
            "Full Name": "Sam Owner",
            "Business Name": "Migration Bakery",
            "Website Generator": "Wix",
            "About JSON": "Family bakery",
            "Reviews Count": 40,
            Rating: 4.8,
            Category: "Bakery",
            City: "New York",
            Website: "https://example.com",
            Email: "lead@example.com"
          } }
        ];
      },
      async createRecord(tableId, fields) { writes.push({ tableId, fields }); return { id: "recThreadTest" }; }
    },
    groq: { async writeEmail() { return { subject: "Fallback", body: "Fallback" }; } },
    claude: { async writeEmail() { return { subject: "Small homepage idea", body: "Hi Sam — I made a small homepage draft. Want to see it?" }; } },
    instantly: {
      async createLead(payload) { instantPayloads.push(payload); return { id: "lead-test-02" }; },
      async listLeads() { return { items: [] }; }
    },
    telegram: { async send(message) { messages.push(message); } }
  });
  assert.equal(result.candidates, 1);
  assert.equal(result.flow, "v2");
  assert.equal(result.exported, 1);
  assert.equal(instantPayloads[0].campaign, config.emailExport.campaignId);
  assert.equal(instantPayloads[0].custom_variables.businessId, "recNewExportLead");
  assert.equal(instantPayloads[0].skip_if_in_campaign, true);
  assert.equal(instantPayloads[0].verify_leads_on_import, false);
  assert.equal(writes[0].tableId, config.airtable.emailThreadsTableId);
  assert.deepEqual(writes[0].fields[tf.rawBusinessRecord], ["recNewExportLead"]);
  assert.equal(writes[0].fields[tf.instantlyLeadId], "lead-test-02");
  assert.equal(writes[0].fields[tf.status], "queued");
  assert.match(writes[0].fields["Queued At"], /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(writes[0].fields[tf.sentAt], undefined);
  assert.match(messages[0], /נטענו: 1/);
});

test("02 blocks an Overture lead until fresh external verification approves it", async () => {
  const instantPayloads = [];
  const baseFields = {
    Email: "owner@example.com",
    "Business Name": "Pending Plumbing",
    "Source System": "overture",
    "Email Eligible": "no",
    "Email Validation Status": "PENDING_EXTERNAL_VERIFICATION",
    "Lead Decision": "pending_verification"
  };
  const run = async (fields, now) => processEmailExportBatch({
    config,
    airtable: {
      async listRecords(tableId) {
        if (tableId === config.airtable.emailThreadsTableId) return [];
        return [{ id: "recOvertureLead", fields }];
      },
      async createRecord() { return { id: "recThread" }; }
    },
    claude: { async writeEmail() { return { subject: "Homepage idea", body: "A short email" }; } },
    instantly: {
      async createLead(payload) { instantPayloads.push(payload); return { id: "lead-overture" }; },
      async listLeads() { return { items: [] }; }
    },
    telegram: { async send() {} }
  }, { now, notify: false });

  const pending = await run(baseFields, new Date("2026-11-24T10:00:00Z"));
  assert.equal(pending.exported, 0);
  assert.equal(pending.skippedUnverified, 1);
  assert.equal(instantPayloads.length, 0);

  const approved = await run({
    ...baseFields,
    "Email Eligible": "yes",
    "Email Validation Status": "GOOD",
    "Email Validation Provider": "external_batch",
    "Email Validation Checked At": "2026-11-23T10:00:00Z",
    "Email Catch All": "no",
    "Email Disposable": "no",
    "Lead Decision": "approved"
  }, new Date("2026-11-24T10:00:00Z"));
  assert.equal(approved.exported, 1);
  assert.equal(instantPayloads.length, 1);
});

test("02 ignores malformed source emails before applying the batch limit", async () => {
  const sent = [];
  const result = await processEmailExportBatch({
    config: { ...config, emailExport: { ...config.emailExport, maxRecords: 1 } },
    airtable: {
      async listRecords(tableId) {
        if (tableId === config.airtable.emailThreadsTableId) return [];
        return [
          { id: "recMalformed", createdTime: "2026-01-01T00:00:00Z", fields: { Email: "owner@example.com?subject=contact" } },
          { id: "recValid", createdTime: "2026-01-02T00:00:00Z", fields: { ...verifiedOutscraper, Email: "owner+test@example.com", "Business Name": "Valid Lead" } }
        ];
      },
      async createRecord() { return { id: "recThread" }; }
    },
    groq: { async writeEmail() { return { subject: "Fallback", body: "Fallback" }; } },
    claude: { async writeEmail() { return { subject: "Quick idea", body: "Short email" }; } },
    instantly: {
      async createLead(payload) { sent.push(payload.email); return { id: "lead-valid" }; },
      async listLeads() { return { items: [] }; }
    },
    telegram: { async send() {} }
  });
  assert.equal(result.candidates, 1);
  assert.equal(result.exported, 1);
  assert.deepEqual(sent, ["owner+test@example.com"]);
  assert.equal(isValidLeadEmail("owner@example.com?subject=contact"), false);
  assert.equal(isValidLeadEmail("owner+test@example.com"), true);
});

test("02 skips an email already documented as sent and continues to the next lead", async () => {
  const tf = config.airtable.emailThreadFields;
  const createdEmails = [];
  const result = await processEmailExportBatch({
    config: { ...config, emailExport: { ...config.emailExport, maxRecords: 1 } },
    airtable: {
      async listRecords(tableId) {
        if (tableId === config.airtable.emailThreadsTableId) {
          return [{ fields: {
            [tf.rawBusinessRecord]: "recEarlierBusiness",
            [tf.recipientEmail]: "duplicate@example.com",
            [tf.status]: "sent"
          } }];
        }
        return [
          { id: "recDuplicateBusiness", createdTime: "2026-01-01T00:00:00Z", fields: { ...verifiedOutscraper, Email: "duplicate@example.com" } },
          { id: "recFreshBusiness", createdTime: "2026-01-02T00:00:00Z", fields: { ...verifiedOutscraper, Email: "fresh@example.com" } }
        ];
      },
      async createRecord() { return { id: "recThread" }; }
    },
    claude: { async writeEmail() { return { subject: "Quick idea", body: "Short email" }; } },
    instantly: {
      async createLead(payload) { createdEmails.push(payload.email); return { id: "lead-fresh" }; },
      async listLeads() { return { items: [] }; }
    },
    telegram: { async send() {} }
  });

  assert.equal(result.candidates, 1);
  assert.equal(result.exported, 1);
  assert.equal(result.skipped, 1);
  assert.deepEqual(createdEmails, ["fresh@example.com"]);
});

test("02 reports the exact failed stage and upstream status without losing the candidate", async () => {
  const tf = config.airtable.emailThreadFields;
  const messages = [];
  const result = await processEmailExportBatch({
    config,
    airtable: {
      async listRecords(tableId) {
        if (tableId === config.airtable.emailThreadsTableId) return [];
        return [{ id: "recWriteDenied", fields: { ...verifiedOutscraper, Email: "lead@example.com", "Business Name": "Diagnostic Lead" } }];
      },
      async createRecord() {
        const error = new Error("Airtable write denied");
        error.code = "AIRTABLE_UPSTREAM_ERROR";
        error.upstreamStatus = 403;
        throw error;
      }
    },
    claude: { async writeEmail() { return { subject: "Quick idea", body: "Short email" }; } },
    instantly: { async createLead() { return { id: "lead-created" }; } },
    telegram: { async send(message) { messages.push(message); } }
  });

  assert.equal(result.failed, 1);
  assert.equal(result.results[0].stage, "airtable_thread");
  assert.equal(result.results[0].upstreamStatus, 403);
  assert.match(messages[0], /airtable_thread\/AIRTABLE_UPSTREAM_ERROR\/403/);
  assert.doesNotMatch(messages[0], /lead@example\.com/);
  assert.equal(tf.status, config.airtable.emailThreadFields.status);
});

test("02 stops the batch after Instantly reports a full account", async () => {
  let generated = 0;
  let instantlyCalls = 0;
  const messages = [];
  const records = ["One", "Two", "Three"].map((name, index) => ({
    id: `recCircuitInstant${index}`,
    createdTime: `2026-01-0${index + 1}T00:00:00Z`,
    fields: { ...verifiedOutscraper, Email: `${name.toLowerCase()}@example.com`, "Business Name": name }
  }));
  const result = await processEmailExportBatch({
    config: { ...config, emailExport: { ...config.emailExport, concurrency: 1, maxRecords: 20 } },
    airtable: {
      async listRecords(tableId) { return tableId === config.airtable.emailThreadsTableId ? [] : records; },
      async createRecord() { throw new Error("should not write a thread"); }
    },
    claude: { async writeEmail() { generated += 1; return { subject: "Quick idea", body: "Short email" }; } },
    instantly: {
      async createLead() {
        instantlyCalls += 1;
        throw Object.assign(new Error("Lead limit reached"), { code: "INSTANTLY_UPSTREAM_ERROR", upstreamStatus: 402 });
      }
    },
    telegram: { async send(message) { messages.push(message); } }
  });

  assert.equal(generated, 1);
  assert.equal(instantlyCalls, 1);
  assert.equal(result.failed, 1);
  assert.equal(result.deferred, 2);
  assert.deepEqual(result.stoppedBy, { stage: "instantly", code: "INSTANTLY_UPSTREAM_ERROR", upstreamStatus: 402 });
  assert.match(messages[0], /נעצרו ויועברו לריצה הבאה: 2/);
});

test("02 stops the batch after Groq exhausts its rate-limit retries", async () => {
  let claudeCalls = 0;
  let groqCalls = 0;
  let instantlyCalls = 0;
  const records = ["One", "Two", "Three"].map((name, index) => ({
    id: `recCircuitGroq${index}`,
    createdTime: `2026-02-0${index + 1}T00:00:00Z`,
    fields: { ...verifiedOutscraper, Email: `${name.toLowerCase()}@example.net`, "Business Name": name }
  }));
  const result = await processEmailExportBatch({
    config: { ...config, emailExport: { ...config.emailExport, concurrency: 1, maxRecords: 20 } },
    airtable: {
      async listRecords(tableId) { return tableId === config.airtable.emailThreadsTableId ? [] : records; },
      async createRecord() { throw new Error("should not write a thread"); }
    },
    claude: { async writeEmail() { claudeCalls += 1; throw new Error("claude unavailable"); } },
    groq: {
      async writeEmail() {
        groqCalls += 1;
        throw Object.assign(new Error("rate limited"), { code: "GROQ_UPSTREAM_ERROR", upstreamStatus: 429 });
      }
    },
    instantly: { async createLead() { instantlyCalls += 1; return { id: "should-not-run" }; } },
    telegram: { async send() {} }
  });

  assert.equal(claudeCalls, 1);
  assert.equal(groqCalls, 1);
  assert.equal(instantlyCalls, 0);
  assert.equal(result.failed, 1);
  assert.equal(result.deferred, 2);
  assert.deepEqual(result.stoppedBy, { stage: "generate_email", code: "GROQ_UPSTREAM_ERROR", upstreamStatus: 429 });
});

test("02 local-noon gate follows Israel daylight saving time", () => {
  assert.equal(isLocalNoon(new Date("2026-07-16T09:30:00Z")), true);
  assert.equal(isLocalNoon(new Date("2026-07-16T10:30:00Z")), false);
  assert.equal(isLocalNoon(new Date("2026-12-16T10:30:00Z")), true);
  assert.equal(isLocalNoon(new Date("2026-12-16T09:30:00Z")), false);
});
