import { repairFirstSketchTest, resendFirstSketchTestEmail, runFirstSketch, runFirstSketchQueue, verifyTestOpenToken } from "../server/first-sketch.js";
import { simulatePositiveReplyTest } from "../server/lead-dashboard.js";
import { verifyGitHubOidcToken } from "../server/overture-handler.js";
import { createRuntimeDependencies } from "../server/runtime.js";
import { deliverRevisedSketch, generateRevisedSketch } from "../server/first-sketch.js";
import { processRevisionQueue, revisionDatabase } from "../server/sketch-revision.js";
import revisionIntake from "../server/sketch-revision-intake.js";

async function authorized(request) {
  const secret = request.method === "GET" ? process.env.CRON_SECRET : process.env.LOCAL_TELEGRAM_RELAY_SECRET;
  const authorization = String(request.headers?.authorization || "").trim();
  if (Boolean(secret) && authorization === `Bearer ${secret}`) return true;
  if (request.method !== "GET" || !authorization.startsWith("Bearer ")) return false;
  if (String(request.query?.mode || "").trim() === "simulate_positive_reply_test") {
    return verifyGitHubOidcToken(authorization.slice(7), {
      audience: "sitesnap-reply-test",
      workflowFiles: ["simulate-positive-reply-test.yml"],
      allowedEvents: ["workflow_dispatch"]
    });
  }
  return verifyGitHubOidcToken(authorization.slice(7), {
    audience: "sitesnap-first-sketch",
    workflowFiles: ["first-sketch-queue.yml"],
    allowedEvents: ["push", "schedule", "workflow_dispatch"]
  });
}

export default async function firstSketchHandler(request, response) {
  if (request.query?.mode === "revision_intake") return revisionIntake(request, response);
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  const origin = String(request.headers?.origin || "");
  if (/^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(origin)) {
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    response.setHeader("Access-Control-Allow-Headers", "Content-Type");
    response.setHeader("Vary", "Origin");
  }
  if (request.method === "OPTIONS") return response.status(204).end();
  if (!["GET", "POST"].includes(request.method)) {
    response.setHeader("Allow", "GET, POST");
    return response.status(405).json({ success: false, code: "METHOD_NOT_ALLOWED" });
  }
  if (request.method === "POST" && request.body?.event === "test_open") {
    const recordId = String(request.body?.record_id || "").trim();
    const businessName = String(request.body?.business_name || "").trim().slice(0, 200);
    const expiresAt = Number(request.body?.expires);
    const token = String(request.body?.token || "").trim();
    const valid = verifyTestOpenToken({
      secret: process.env.LOCAL_TELEGRAM_RELAY_SECRET,
      recordId,
      businessName,
      expiresAt,
      token
    });
    if (!valid) return response.status(401).json({ success: false, code: "INVALID_TEST_OPEN_TOKEN" });
    try {
      const dependencies = createRuntimeDependencies({ notifications: true });
      if (!dependencies.telegram) return response.status(503).json({ success: false, code: "TELEGRAM_NOT_CONFIGURED" });
      const openedAt = Number.isFinite(Date.parse(request.body?.opened_at))
        ? new Date(request.body.opened_at).toISOString()
        : new Date().toISOString();
      const pageUrl = /^https:\/\/[^\s]{1,500}$/i.test(String(request.body?.page_url || ""))
        ? String(request.body.page_url)
        : "";
      const sent = await dependencies.telegram.send([
        "[TEST 04] סקיצה נפתחה",
        businessName,
        openedAt,
        pageUrl
      ].filter(Boolean).join("\n"));
      return response.status(200).json({ success: true, testMode: true, telegramMessageId: sent?.message_id || null });
    } catch (error) {
      console.error(JSON.stringify({ event: "scenario_04_test_open_failed", message: String(error.message || "").slice(0, 300) }));
      return response.status(500).json({ success: false, code: "TEST_OPEN_FAILED" });
    }
  }
  if (!await authorized(request)) return response.status(401).json({ success: false, code: "UNAUTHORIZED" });

  const testMode = request.body?.test === true;
  if (!testMode && process.env.SCENARIO_04_MODE !== "live") {
    return response.status(503).json({ success: false, code: "SCENARIO_04_DISABLED" });
  }
  try {
    if (request.method === "GET" && String(request.query?.mode || "").trim() === "simulate_positive_reply_test") {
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
      });
      console.log(JSON.stringify({ event: "positive_reply_workflow_test_completed", ...result }));
      return response.status(200).json(result);
    }
    const dependencies = createRuntimeDependencies({
      airtable: true,
      firstSketch: true,
      vercelDelivery: true,
      notifications: true,
      instantly: request.method === "GET"
    });
    const result = request.method === "GET" && request.query?.mode === "revisions"
      ? process.env.SCENARIO_05_MODE === "live"
        ? await processRevisionQueue(revisionDatabase(), {
            generate: job => generateRevisedSketch(job, dependencies),
            deliver: sketch => deliverRevisedSketch(sketch, dependencies)
          })
        : { processed: 0, status: "disabled" }
      : testMode && request.body?.repair_url
      ? await repairFirstSketchTest(dependencies, {
          recordId: request.body?.record_id,
          sourceUrl: request.body?.repair_url
        })
      : testMode && request.body?.email_only === true
      ? await resendFirstSketchTestEmail(dependencies, {
          recordId: request.body?.record_id,
          businessName: request.body?.business_name,
          draftUrl: request.body?.draft_url
        })
      : request.method === "POST" && request.body?.record_id
        ? await runFirstSketch(request.body.record_id, dependencies, {
            testMode,
            redirectEmail: !testMode && process.env.SCENARIO_04_EMAIL_MODE !== "customer",
            retryEmail: !testMode && request.body?.retry_email === true
          })
        : await runFirstSketchQueue(dependencies, { cutoverAt: process.env.SCENARIO_04_CUTOVER_AT });
    if (request.method === "GET" && !request.query?.mode && !result.processed && process.env.SCENARIO_05_MODE === "live") {
      result.revision = await processRevisionQueue(revisionDatabase(), {
        generate: job => generateRevisedSketch(job, dependencies),
        deliver: sketch => deliverRevisedSketch(sketch, dependencies)
      });
    }
    console.log(JSON.stringify({ event: "scenario_04_completed", ...result }));
    return response.status(200).json(result);
  } catch (error) {
    console.error(JSON.stringify({
      event: "scenario_04_failed",
      code: error.code || "SCENARIO_04_FAILED",
      message: String(error.message || "").slice(0, 300),
      upstreamStatus: error.upstreamStatus || null
    }));
    return response.status(500).json({
      success: false,
      code: error.code || "SCENARIO_04_FAILED",
      ...(String(request.query?.mode || "").trim() === "simulate_positive_reply_test" && error.diagnostics
        ? { diagnostics: error.diagnostics }
        : {}),
      ...(request.body?.test === true && error.stage ? { stage: error.stage } : {})
    });
  }
}
