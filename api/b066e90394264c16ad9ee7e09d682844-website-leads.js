import { waitUntil } from "@vercel/functions";
import { createRuntimeDependencies } from "../server/runtime.js";
import { runFirstSketchQueue } from "../server/first-sketch.js";
import { processWebsiteLead } from "../server/workflows.js";

function headers(response) {
  response.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  response.setHeader("Access-Control-Allow-Headers", "Content-Type");
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
}

export default async function handler(request, response) {
  headers(response);
  if (request.method === "OPTIONS") return response.status(204).end();
  if (request.method !== "POST") {
    response.setHeader("Allow", "POST, OPTIONS");
    return response.status(405).json({ success: false, code: "METHOD_NOT_ALLOWED" });
  }
  try {
    const dependencies = createRuntimeDependencies({ airtable: true, notifications: true });
    const result = await processWebsiteLead(request.body, dependencies);
    const recordId = result.generation_record_id;
    if (recordId && dependencies.dataBackend === "postgres" &&
        process.env.VERCEL_ENV === "production" && process.env.SCENARIO_04_MODE === "live") {
      function logQueueError(error) {
        console.error(JSON.stringify({
          event: "website_sketch_background_failed", recordId,
          code: error.code || "WEBSITE_SKETCH_BACKGROUND_FAILED", stage: error.stage || null
        }));
      }
      try {
        waitUntil(Promise.resolve().then(async () => {
          const result = await runFirstSketchQueue({
            ...dependencies,
            ...createRuntimeDependencies({ firstSketch: true, vercelDelivery: true })
          }, { recordId, cutoverAt: process.env.SCENARIO_04_CUTOVER_AT, trigger: "website" });
          console.log(JSON.stringify({ event: "website_sketch_background_completed", recordId, processed: result.processed }));
        }).catch(logQueueError));
      } catch (error) {
        logQueueError(error);
      }
    }
    return response.status(201).json(result);
  } catch (error) {
    const status = Number.isInteger(error.status) ? error.status : 500;
    console.error(JSON.stringify({
      event: "website_lead_failed",
      code: error.code || "WEBSITE_LEAD_FAILED",
      message: String(error.message || "").slice(0, 300),
      upstreamStatus: error.upstreamStatus || null
    }));
    return response.status(status).json({
      success: false,
      code: error.code || (status < 500 ? "INVALID_REQUEST" : "WEBSITE_LEAD_FAILED")
    });
  }
}
