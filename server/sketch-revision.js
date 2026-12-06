import { createHmac, timingSafeEqual } from "node:crypto";
import { neon } from "@neondatabase/serverless";

export function revisionToken(recordId, secret = process.env.SKETCH_REVISION_SECRET) {
  return secret ? createHmac("sha256", secret).update("revision:" + recordId).digest("hex") : "";
}

export function validRevisionToken(recordId, token, secret) {
  const expected = revisionToken(recordId, secret);
  return /^rec[a-z0-9]{10,40}$/i.test(recordId) && /^[a-f0-9]{64}$/.test(token)
    && Boolean(expected) && timingSafeEqual(Buffer.from(expected), Buffer.from(token));
}

export function revisionAttachment(value) {
  if (!value) return null;
  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match || match[2].length > 2800000) throw new Error("Attach a PNG, JPEG or WebP image of up to 2 MB.");
  const bytes = Buffer.from(match[2], "base64");
  const valid = match[1] === "png" ? bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a"
    : match[1] === "jpeg" ? bytes.subarray(0, 3).toString("hex") === "ffd8ff"
    : bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
  if (!valid || bytes.length > 2 * 1024 * 1024) throw new Error("The attached image is invalid or too large.");
  return value;
}

export function revisionDatabase() {
  return neon(process.env.DATABASE_URL);
}

export async function enqueueRevision(sql, { recordId, notes, attachment }) {
  const rows = await sql`INSERT INTO sketch_revisions (record_id, notes, attachment)
    VALUES (${recordId}, ${notes}, ${attachment})
    ON CONFLICT (record_id) DO NOTHING RETURNING record_id`;
  return Boolean(rows.length);
}

export async function revisionStatus(sql, recordId) {
  const [row] = await sql`SELECT status, draft_url, created_at, updated_at
    FROM sketch_revisions WHERE record_id = ${recordId}`;
  return row || null;
}

export async function processRevisionQueue(sql, { generate, deliver }, { recordId = null } = {}) {
  const [job] = await sql`UPDATE sketch_revisions SET status = 'building', updated_at = now()
    WHERE record_id = (SELECT record_id FROM sketch_revisions WHERE status = 'queued' AND (${recordId}::text IS NULL OR record_id = ${recordId})
      ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`;
  if (!job) return { processed: 0 };
  try {
    const result = await generate(job);
    await sql`UPDATE sketch_revisions SET status = 'sending', draft_url = ${result.draftUrl}, updated_at = now()
      WHERE record_id = ${job.record_id}`;
    await deliver(result);
    await sql`UPDATE sketch_revisions SET status = 'sent', attachment = NULL, updated_at = now()
      WHERE record_id = ${job.record_id}`;
    return { processed: 1, status: "sent" };
  } catch (error) {
    console.error(JSON.stringify({
      event: "sketch_revision_failed",
      recordId: job.record_id,
      code: error.code || error.name,
      upstreamStatus: error.upstreamStatus || null,
      stage: error.stage || null
    }));
    await sql`UPDATE sketch_revisions SET status = CASE WHEN status = 'sending' THEN 'check_delivery' ELSE 'failed' END,
      updated_at = now() WHERE record_id = ${job.record_id}`;
    return { processed: 1, status: "needs_review",
      ...(recordId ? { error: error.code || error.name, upstreamStatus: error.upstreamStatus || null, stage: error.stage || null,
        detail: String(error.message || "").slice(0, 250) } : {}) };
  }
}
