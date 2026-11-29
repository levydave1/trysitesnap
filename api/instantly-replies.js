import { authorizedInstantlyWebhook, processInstantlyReply } from "../server/instantly-replies.js";
import { createRuntimeDependencies } from "../server/runtime.js";

export default async function handler(request, response) {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  if (request.method !== "POST") {
    response.setHeader("Allow", "POST");
    return response.status(405).json({ success: false, code: "METHOD_NOT_ALLOWED" });
  }
  if (!authorizedInstantlyWebhook(request)) {
    return response.status(401).json({ success: false, code: "UNAUTHORIZED" });
  }
  try {
    const runtime = createRuntimeDependencies({ airtable: true });
    const result = await processInstantlyReply(request.body || {}, {
      config: runtime.config,
      data: runtime.airtable
    });
    console.log(JSON.stringify({ event: "instantly_reply_processed", ...result }));
    return response.status(200).json(result);
  } catch (error) {
    console.error(JSON.stringify({
      event: "instantly_reply_failed",
      code: error.code || "INSTANTLY_REPLY_FAILED",
      message: text(error.message).slice(0, 300)
    }));
    return response.status(Number.isInteger(error.status) ? error.status : 500).json({
      success: false,
      code: error.code || "INSTANTLY_REPLY_FAILED"
    });
  }
}

function text(value) {
  return String(value ?? "").trim();
}
