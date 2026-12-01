import {
  createAirtableClient,
  createClaudeClient,
  createClaudeSiteAuditClient,
  createClaudeTextClient,
  createClaudeVisionClient,
  createCloudflareClient,
  createGroqClient,
  createInstantlyClient,
  createMailRelayClient,
  createMillionVerifierClient,
  createOutscraperClient,
  createPexelsClient,
  createTavilyClient,
  createTelegramClient,
  createVercelDeliveryClient
} from "./clients.js";
import { airtableFieldNamesByTable, config } from "./config.js";
import { createPostgresDataClient } from "./data-store.js";

export function createRuntimeDependencies(needs = {}) {
  const dependencies = { config };
  if (needs.airtable) {
    const dataBackend = String(process.env.DATA_BACKEND || "postgres").trim().toLowerCase();
    if (!new Set(["airtable", "postgres"]).has(dataBackend)) {
      throw new Error(`Unsupported DATA_BACKEND: ${dataBackend}`);
    }
    dependencies.dataBackend = dataBackend;
    dependencies.airtable = dataBackend === "postgres"
      ? createPostgresDataClient({
          databaseUrl: process.env.DATABASE_URL,
          defaultTableId: config.airtable.tableId,
          fieldNamesByTable: airtableFieldNamesByTable
        })
      : createAirtableClient({
          baseId: config.airtable.baseId,
          tableId: config.airtable.tableId,
          accessToken: process.env.AIRTABLE_ACCESS_TOKEN,
          timeoutMs: config.upstreamTimeoutMs
        });
  }
  if (needs.cloudflare) {
    dependencies.cloudflare = createCloudflareClient({
      accountId: config.cloudflare.accountId,
      apiToken: process.env.CLOUDFLARE_API_TOKEN,
      timeoutMs: config.upstreamTimeoutMs
    });
  }
  if (needs.outscraper) {
    if (!config.outscraper.enabled) {
      const error = new Error("Outscraper is disabled");
      error.code = "OUTSCRAPER_DISABLED";
      throw error;
    }
    dependencies.outscraper = createOutscraperClient({
      apiKey: process.env.OUTSCRAPER_API_KEY,
      endpoint: config.outscraper.endpoint,
      timeoutMs: config.outscraper.timeoutMs
    });
  }
  if (needs.millionVerifier) {
    dependencies.millionVerifier = createMillionVerifierClient({
      apiKey: process.env.MILLIONVERIFIER_API_KEY,
      endpoint: config.millionVerifier.endpoint,
      timeoutMs: config.millionVerifier.timeoutMs
    });
  }
  if (needs.siteQuality) {
    dependencies.siteQuality = createClaudeSiteAuditClient({
      apiKey: process.env.ANTHROPIC_API_KEY,
      model: config.siteQuality.model,
      timeoutMs: 60000
    });
  }
  if (needs.emailExport) {
    dependencies.emailQualityGate = true;
    dependencies.claude = createClaudeClient({
      apiKey: process.env.ANTHROPIC_API_KEY,
      model: config.emailExport.claudeModel,
      timeoutMs: 60000
    });
    dependencies.groq = createGroqClient({
      apiKey: process.env.GROQ_API_KEY,
      model: config.emailExport.groqModel,
      timeoutMs: 45000,
      minIntervalMs: config.emailExport.groqMinIntervalMs
    });
    dependencies.instantly = createInstantlyClient({
      apiKey: process.env.INSTANTLY_API_KEY,
      timeoutMs: 30000
    });
  }
  if (needs.instantly && !dependencies.instantly) {
    dependencies.instantly = createInstantlyClient({
      apiKey: process.env.INSTANTLY_API_KEY,
      timeoutMs: 30000
    });
  }
  if (needs.emailDraft) {
    dependencies.emailQualityGate = true;
    dependencies.claude = createClaudeClient({
      apiKey: process.env.ANTHROPIC_API_KEY,
      model: config.emailExport.claudeModel,
      timeoutMs: 60000
    });
    dependencies.groq = createGroqClient({
      apiKey: process.env.GROQ_API_KEY,
      model: config.emailExport.groqModel,
      timeoutMs: 45000,
      minIntervalMs: config.emailExport.groqMinIntervalMs
    });
  }
  if (needs.firstSketch) {
    dependencies.tavily = createTavilyClient({
      apiKey: process.env.TAVILY_API_KEY,
      timeoutMs: 45000
    });
    dependencies.pexels = createPexelsClient({
      apiKey: process.env.PEXELS_API_KEY,
      timeoutMs: config.upstreamTimeoutMs
    });
    dependencies.sketchBrief = createClaudeTextClient({
      apiKey: process.env.ANTHROPIC_API_KEY,
      model: config.firstSketch.briefModel,
      timeoutMs: 75000,
      attempts: 2
    });
    dependencies.sketchHtml = createClaudeTextClient({
      apiKey: process.env.ANTHROPIC_API_KEY,
      model: config.firstSketch.htmlModel,
      timeoutMs: 150000,
      attempts: 1
    });
    dependencies.sketchVision = createClaudeVisionClient({
      apiKey: process.env.ANTHROPIC_API_KEY,
      model: config.firstSketch.htmlModel,
      timeoutMs: 90000,
      attempts: 1
    });
    dependencies.sketchAudit = createClaudeTextClient({
      apiKey: process.env.ANTHROPIC_API_KEY,
      model: config.firstSketch.auditModel,
      timeoutMs: 120000,
      attempts: 2
    });
  }
  if (needs.vercelDelivery) {
    dependencies.vercelDelivery = createVercelDeliveryClient({
      projectId: config.vercelDelivery.projectId,
      teamId: config.vercelDelivery.teamId,
      token: process.env.VERCEL_DELIVERY_TOKEN,
      timeoutMs: config.upstreamTimeoutMs
    });
  }
  if (needs.notifications) {
    dependencies.telegram = process.env.TELEGRAM_BOT_TOKEN
      ? createTelegramClient({
          botToken: process.env.TELEGRAM_BOT_TOKEN,
          chatId: config.notifications.telegramChatId,
          timeoutMs: config.upstreamTimeoutMs
        })
      : null;
    dependencies.mail = process.env.MAIL_RELAY_URL && process.env.MAIL_RELAY_SECRET
      ? createMailRelayClient({
          url: process.env.MAIL_RELAY_URL,
          secret: process.env.MAIL_RELAY_SECRET,
          from: config.notifications.mailFrom,
          timeoutMs: config.upstreamTimeoutMs
        })
      : null;
  }
  return dependencies;
}
