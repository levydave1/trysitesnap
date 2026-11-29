import { runDailyColdOutreachBatch } from "./backlog-preparation.js";
import { createRuntimeDependencies } from "./runtime.js";

function authorized(request) {
  const secret = process.env.CRON_SECRET;
  return Boolean(secret) && request.headers?.authorization === `Bearer ${secret}`;
}

function number(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function isForceExportRequest() {
  return false;
}

export async function emailExportHandler(request, response) {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  if (!["GET", "POST"].includes(request.method)) {
    response.setHeader("Allow", "GET, POST");
    return response.status(405).json({ success: false, code: "METHOD_NOT_ALLOWED" });
  }
  if (!authorized(request)) return response.status(401).json({ success: false, code: "UNAUTHORIZED" });

  try {
    const runtime = createRuntimeDependencies({
      airtable: true,
      millionVerifier: true,
      emailDraft: true,
      instantly: true,
      notifications: true
    });
    const result = await runDailyColdOutreachBatch({
      config: runtime.config,
      data: runtime.airtable,
      millionVerifier: runtime.millionVerifier,
      claude: runtime.claude,
      groq: runtime.groq,
      emailQualityGate: runtime.emailQualityGate,
      instantly: runtime.instantly
    }, {
      dailyLimit: number(request.body?.daily_limit ?? request.query?.daily_limit, runtime.config.emailExport.dailyLimit),
      runLimit: number(request.body?.run_limit ?? request.query?.run_limit, runtime.config.emailExport.runLimit),
      verificationConcurrency: 2,
      draftConcurrency: 3,
      uploadConcurrency: 2
    });
    console.log(JSON.stringify({
      event: "cold_outreach_batch_completed",
      dailyLimit: result.dailyLimit,
      uploadedToday: result.uploadedToday,
      remainingBeforeRun: result.remainingBeforeRun,
      verified: result.verification?.approved || 0,
      drafted: result.drafts?.drafted || 0,
      uploaded: result.upload?.uploaded || 0,
      failed: result.upload?.failed || 0
    }));
    if (result.upload?.uploaded) {
      await runtime.telegram?.send([
        "SiteSnap cold outreach batch",
        `Verified: ${result.verification?.approved || 0}`,
        `Drafted: ${result.drafts?.drafted || 0}`,
        `Queued in Instantly: ${result.upload.uploaded}`,
        `Daily total before this run: ${result.uploadedToday}`
      ].join("\n")).catch(() => undefined);
    }
    return response.status(result.upload?.failed ? 207 : 200).json(result);
  } catch (error) {
    console.error(JSON.stringify({
      event: "cold_outreach_batch_failed",
      code: error.code || "COLD_OUTREACH_BATCH_FAILED",
      message: String(error.message || "").slice(0, 300),
      upstreamStatus: error.upstreamStatus || null
    }));
    return response.status(500).json({ success: false, code: error.code || "COLD_OUTREACH_BATCH_FAILED" });
  }
}
