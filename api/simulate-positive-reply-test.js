import { createRuntimeDependencies } from "../server/runtime.js";
import { simulatePositiveReplyTest } from "../server/lead-dashboard.js";
import { verifyGitHubOidcToken } from "../server/overture-handler.js";

function text(value) {
  return String(value ?? "").trim();
}

export default async function handler(request, response) {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  if (request.method !== "GET") {
    response.setHeader("Allow", "GET");
    return response.status(405).json({ success: false, code: "METHOD_NOT_ALLOWED" });
  }
  const authorization = text(request.headers?.authorization);
  const authorized = authorization.startsWith("Bearer ") && await verifyGitHubOidcToken(authorization.slice(7), {
    audience: "sitesnap-reply-test",
    workflowFiles: ["simulate-positive-reply-test.yml"],
    allowedEvents: ["workflow_dispatch"]
  });
  if (!authorized) return response.status(401).json({ success: false, code: "UNAUTHORIZED" });

  try {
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
  } catch (error) {
    console.error(JSON.stringify({
      event: "positive_reply_workflow_test_failed",
      code: error.code || "POSITIVE_REPLY_TEST_FAILED",
      message: text(error.message).slice(0, 300)
    }));
    return response.status(Number.isInteger(error.status) ? error.status : 500).json({
      success: false,
      code: error.code || "POSITIVE_REPLY_TEST_FAILED"
    });
  }
}
