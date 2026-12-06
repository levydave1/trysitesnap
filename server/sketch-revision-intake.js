import { createRuntimeDependencies } from "./runtime.js";
import { enqueueRevision, revisionAttachment, revisionDatabase, validRevisionToken } from "./sketch-revision.js";

export default async function handler(request, response) {
  response.setHeader("Cache-Control", "no-store");
  if (request.method !== "POST") return response.status(405).json({ error: "POST required." });
  if (process.env.SCENARIO_05_MODE !== "live") return response.status(503).json({ error: "Change requests are temporarily unavailable." });
  const { record_id: recordId, token, notes, attachment } = request.body || {};
  if (typeof recordId !== "string" || typeof token !== "string" || !validRevisionToken(recordId, token)) {
    return response.status(403).json({ error: "Open the change form from your original website sketch." });
  }
  if (typeof notes !== "string" || !notes.trim() || notes.length > 6000) {
    return response.status(400).json({ error: "Describe your changes in up to 6,000 characters." });
  }
  let image;
  try {
    image = revisionAttachment(attachment);
  } catch (error) {
    return response.status(400).json({ error: error.message });
  }
  try {
    const { airtable, config } = createRuntimeDependencies({ airtable: true });
    const record = await airtable.getRecord(recordId);
    if (!record.fields?.[config.firstSketch.fields.auditedOutput] && !record.fields?.["gemini output"]) {
      return response.status(409).json({ error: "This sketch is unavailable for automatic changes." });
    }
    const queued = await enqueueRevision(revisionDatabase(), { recordId, notes: notes.trim(), attachment: image });
    return response.status(queued ? 202 : 409).json({ queued,
      ...(queued ? {} : { error: "A change request already exists. Email our team for additional changes." }) });
  } catch {
    return response.status(503).json({ error: "We couldn't accept your request. Try again or email our team." });
  }
}
