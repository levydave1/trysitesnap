import { createPublicKey, verify as verifySignature } from "node:crypto";
import { createRuntimeDependencies } from "./runtime.js";
import {
  applyExternalVerificationResults,
  ingestOverturePlaces,
  pendingVerificationBatch
} from "./overture-leads.js";
import { verifyPendingEmails } from "./millionverifier.js";
import { runDailyColdOutreachBatch } from "./backlog-preparation.js";
import { applySiteQualityResults, siteQualityCandidates } from "./site-quality.js";

function text(value) {
  return String(value ?? "").trim();
}

function decodePart(value) {
  return JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
}

function audienceMatches(value, expectedAudience) {
  const audiences = Array.isArray(value) ? value : [value];
  return audiences.includes(expectedAudience);
}

export async function verifyGitHubOidcToken(token, options = {}) {
  try {
    const parts = text(token).split(".");
    if (parts.length !== 3) return false;
    const header = decodePart(parts[0]);
    const claims = decodePart(parts[1]);
    if (header.alg !== "RS256" || !text(header.kid)) return false;
    const nowSeconds = Math.floor(Number(options.now || Date.now()) / 1000);
    if (claims.iss !== "https://token.actions.githubusercontent.com") return false;
    const expectedAudience = text(options.audience || "sitesnap-overture");
    const workflowFiles = Array.isArray(options.workflowFiles) && options.workflowFiles.length
      ? options.workflowFiles.map(text).filter(Boolean)
      : ["overture-leads.yml"];
    const allowedEvents = Array.isArray(options.allowedEvents) && options.allowedEvents.length
      ? options.allowedEvents.map(text).filter(Boolean)
      : ["workflow_dispatch", "schedule"];
    if (!audienceMatches(claims.aud, expectedAudience)) return false;
    if (claims.repository !== "levydave1/trysitesnap") return false;
    if (claims.ref !== "refs/heads/main") return false;
    const workflowRef = text(claims.workflow_ref);
    const regularWorkflow = allowedEvents.includes(claims.event_name)
      && workflowFiles.some((file) => workflowRef.endsWith(`/.github/workflows/${file}@refs/heads/main`));
    if (!regularWorkflow) return false;
    if (!Number.isFinite(Number(claims.exp)) || nowSeconds >= Number(claims.exp)) return false;
    if (Number.isFinite(Number(claims.nbf)) && nowSeconds < Number(claims.nbf) - 30) return false;

    const fetchImpl = options.fetchImpl || fetch;
    const response = await fetchImpl("https://token.actions.githubusercontent.com/.well-known/jwks", {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) return false;
    const jwks = await response.json();
    const jwk = (jwks.keys || []).find((key) => key.kid === header.kid && key.kty === "RSA");
    if (!jwk) return false;
    return verifySignature(
      "RSA-SHA256",
      Buffer.from(`${parts[0]}.${parts[1]}`),
      createPublicKey({ key: jwk, format: "jwk" }),
      Buffer.from(parts[2], "base64url")
    );
  } catch {
    return false;
  }
}

export async function authorizedOvertureRequest(request) {
  const secret = process.env.OVERTURE_INGEST_SECRET || process.env.CRON_SECRET;
  const authorization = text(request.headers?.authorization);
  if (!authorization.startsWith("Bearer ")) return false;
  const token = authorization.slice(7);
  if (secret && token === secret) return true;
  return verifyGitHubOidcToken(token, {
    workflowFiles: ["overture-leads.yml", "cold-outreach.yml"],
    allowedEvents: ["workflow_dispatch", "schedule"]
  });
}

function positiveInteger(value, fallback, maximum) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) return fallback;
  return Math.min(maximum, number);
}

function linkedRecordIds(value) {
  if (Array.isArray(value)) return value.map(text).filter((id) => id.startsWith("rec"));
  const raw = text(value);
  if (!raw.startsWith("[")) return raw.startsWith("rec") ? [raw] : [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(text).filter((id) => id.startsWith("rec")) : [];
  } catch {
    return [];
  }
}

export async function overtureHandler(request, response) {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  if (!["GET", "POST"].includes(request.method)) {
    response.setHeader("Allow", "GET, POST");
    return response.status(405).json({ success: false, code: "METHOD_NOT_ALLOWED" });
  }
  if (request.method==="POST" && ["copy_candidates","copy_results"].includes(request.body?.action)) {
    if(!await verifyGitHubOidcToken(text(request.headers?.authorization).replace(/^Bearer /,''),{workflowFiles:["copy-scan.yml"],allowedEvents:["workflow_dispatch"]}))return response.status(401).json({success:false});
    const {scanJobs}=await import("./copy-refresh.js");
    return response.status(200).json(await scanJobs(request.body));
  }
  if (!await authorizedOvertureRequest(request)) return response.status(401).json({ success: false, code: "UNAUTHORIZED" });

  try {
    const action = text(request.body?.action || request.query?.action || "ingest").toLowerCase();
    const verificationDryRun = request.body?.dry_run === true;
    const scanOnly = action === "daily_scan_jobs";
    const stagedExport = action === "instantly_export_batch";
    const siteQualityResults = action === "site_quality_results";
    const dependencies = createRuntimeDependencies({
      airtable: true,
      millionVerifier: (action === "millionverifier" && !verificationDryRun) || stagedExport || scanOnly,
      siteQuality: siteQualityResults && !verificationDryRun,
      instantly: stagedExport
    });
    const data = dependencies.airtable;

    if (request.method === "GET") {
      const records = await data.listRecords(dependencies.config.airtable.rawOutscraperTableId, {
        fields: ["Email", "Business Name", "Website", "Source System", "Lead Decision"]
      });
      const batch = pendingVerificationBatch(records, positiveInteger(request.query?.limit, 500, 2000));
      return response.status(200).json({
        success: true,
        action: "verification_batch",
        count: batch.length,
        leads: batch
      });
    }

    if (action === "verification_results") {
      const results = Array.isArray(request.body?.results) ? request.body.results : [];
      if (!results.length || results.length > 2000) {
        return response.status(400).json({ success: false, code: "INVALID_VERIFICATION_RESULTS" });
      }
      const result = await applyExternalVerificationResults(results, {
        config: dependencies.config,
        data
      }, { dryRun: request.body?.dry_run === true });
      console.log(JSON.stringify({ event: "overture_verification_results_applied", ...result }));
      return response.status(200).json(result);
    }

    if (action === "site_quality_candidates") {
      const scope = text(request.body?.scope).toLowerCase() === "backlog" ? "backlog" : "overture";
      const [records, threads] = await Promise.all([
        data.listRecords(dependencies.config.airtable.rawOutscraperTableId, {
          fields: ["Business Name", "Category", "Website", "Social Profiles JSON", "Company Facebook", "Company Instagram", "Company LinkedIn", "Company YouTube", "Facebook", "Instagram", "LinkedIn", "Source System", "Lead Decision", "Lead Score", "Email", "Email Status", "Email Enrichment Status", "Email Validation Status", "Website Quality Status", "Website Quality Decision", "Website Quality Checked At"]
        }),
        scope === "backlog"
          ? data.listRecords(dependencies.config.airtable.emailThreadsTableId, { fields: ["Business ID", "To Email", "Reply Status"] })
          : Promise.resolve([])
      ]);
      const contactedRecordIds = new Set();
      const contactedEmails = new Set();
      for (const thread of threads) {
        const status = text(thread.fields?.["Reply Status"]).toLowerCase();
        if (status && !["queued", "sent", "delivered", "replied"].includes(status)) continue;
        linkedRecordIds(thread.fields?.["Business ID"]).forEach((id) => contactedRecordIds.add(id));
        const email = text(thread.fields?.["To Email"]).toLowerCase();
        if (email) contactedEmails.add(email);
      }
      const leads = siteQualityCandidates(records, {
        limit: positiveInteger(request.body?.limit, dependencies.config.siteQuality.batchLimit, 100),
        retryHours: dependencies.config.siteQuality.retryHours,
        retryErrors: request.body?.retry_errors === true,
        scope,
        contactedRecordIds,
        contactedEmails
      });
      return response.status(200).json({ success: true, scope, count: leads.length, leads });
    }

    if (action === "site_quality_results") {
      const results = Array.isArray(request.body?.results) ? request.body.results : [];
      if (!results.length || results.length > 10) return response.status(400).json({ success: false, code: "INVALID_SITE_QUALITY_RESULTS" });
      const result = await applySiteQualityResults({ config: dependencies.config, data, siteQuality: dependencies.siteQuality }, results, { dryRun: verificationDryRun });
      console.log(JSON.stringify({ event: "site_quality_batch_completed", ...result, results: undefined }));
      return response.status(result.errors ? 207 : 200).json(result);
    }

    if (action === "millionverifier") {
      const recordId = text(request.body?.record_id || request.body?.recordId);
      if (!recordId && request.body?.confirm !== "VERIFY_PENDING_EMAILS") {
        return response.status(400).json({ success: false, code: "BATCH_CONFIRMATION_REQUIRED" });
      }
      const result = await verifyPendingEmails({
        config: dependencies.config,
        data,
        millionVerifier: dependencies.millionVerifier
      }, {
        recordId,
        limit: positiveInteger(request.body?.limit, dependencies.config.millionVerifier.batchLimit, 100),
        concurrency: positiveInteger(request.body?.concurrency, dependencies.config.millionVerifier.concurrency, 5),
        dryRun: verificationDryRun
      });
      console.log(JSON.stringify({ event: "millionverifier_batch_completed", ...result, results: undefined }));
      return response.status(200).json(result);
    }

    if (action === "instantly_export") {
      return response.status(409).json({ success: false, code: "STAGED_PIPELINE_REQUIRED" });
    }

    if (stagedExport || scanOnly) {
      if (!scanOnly && request.body?.confirm !== "EXPORT_VERIFIED_BATCH") {
        return response.status(400).json({ success: false, code: "BATCH_EXPORT_CONFIRMATION_REQUIRED" });
      }
      const limit = positiveInteger(request.body?.limit, 5, dependencies.config.emailExport.maxRecords);
      const dailyLimit = positiveInteger(request.body?.daily_limit, limit, 100);
      const runLimit = positiveInteger(
        request.body?.run_limit,
        Math.min(limit, dependencies.config.emailExport.runLimit),
        dependencies.config.emailExport.maxRecords
      );
      const result = await runDailyColdOutreachBatch({
        config: dependencies.config,
        data,
        millionVerifier: dependencies.millionVerifier,
        instantly: dependencies.instantly
      }, {
        dailyLimit, runLimit, scanOnly,
        scanned: stagedExport && Array.isArray(request.body.scanned) ? new Map(request.body.scanned.slice(0,20).map(x=>[x.id,x])) : undefined
      });
      if(scanOnly)return response.status(200).json({jobs:result.jobs||[],remaining:result.remaining||0});
      console.log(JSON.stringify({
        event: "staged_instantly_batch_completed",
        dailyLimit,
        runLimit,
        verified: result.verification?.approved || 0,
        drafted: result.drafts?.drafted || 0,
        uploaded: result.upload?.uploaded || 0,
        failed: result.upload?.failed || 0
      }));
      return response.status(result.upload?.failed ? 207 : 200).json(result);
    }

    if (action === "migrate_schema") {
      if (typeof data.ensureLeadSchema !== "function") {
        return response.status(503).json({ success: false, code: "POSTGRES_SCHEMA_REQUIRED" });
      }
      const result = await data.ensureLeadSchema(dependencies.config.airtable.rawOutscraperTableId);
      console.log(JSON.stringify({ event: "overture_lead_schema_ready", ...result }));
      return response.status(200).json({ success: true, ...result });
    }

    const places = Array.isArray(request.body?.places) ? request.body.places : [];
    if (!places.length || places.length > 50) {
      return response.status(400).json({ success: false, code: "INVALID_OVERTURE_BATCH", maximum: 50 });
    }
    const result = await ingestOverturePlaces(places, {
      config: dependencies.config,
      data
    }, {
      runName: text(request.body?.run_name),
      minimumScore: request.body?.minimum_score,
      dryRun: request.body?.dry_run === true
    });
    console.log(JSON.stringify({
      event: "overture_batch_processed",
      inspected: result.inspected,
      accepted: result.accepted,
      created: result.created,
      pendingExternalVerification: result.pendingExternalVerification,
      rejectionCounts: result.rejectionCounts
    }));
    return response.status(200).json(result);
  } catch (error) {
    console.error(JSON.stringify({
      event: "overture_pipeline_failed",
      code: error.code || "OVERTURE_PIPELINE_FAILED",
      message: text(error.message).slice(0, 300)
    }));
    return response.status(500).json({ success: false, code: error.code || "OVERTURE_PIPELINE_FAILED" });
  }
}
