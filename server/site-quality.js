const ELIGIBLE_DECISIONS = new Set(["eligible", "profile_only_eligible"]);

function text(value) { return String(value ?? "").trim(); }
function lower(value) { return text(value).toLowerCase(); }
function clamp(value, minimum = 0, maximum = 100) { return Math.max(minimum, Math.min(maximum, Number(value) || 0)); }
function parseJson(value, fallback) {
  if (!value) return fallback;
  if (Array.isArray(value) || (typeof value === "object" && value !== null)) return value;
  try { return JSON.parse(value); } catch { return fallback; }
}
function socialProfiles(fields) {
  const profiles = parseJson(fields["Social Profiles JSON"], []);
  const explicit = [
    fields["Company Facebook"], fields["Company Instagram"], fields["Company LinkedIn"],
    fields["Company YouTube"], fields.Facebook, fields.Instagram, fields.LinkedIn
  ].map(text).filter(Boolean);
  return [...new Set([...(Array.isArray(profiles) ? profiles.map(text).filter(Boolean) : []), ...explicit])];
}

function passedHistoricalSiteQualityGates(record) {
  const fields = record?.fields || {};
  if (lower(fields["Source System"]) !== "outscraper") return false;
  if (!text(fields["Business Name"]) || !text(fields.Email)) return false;
  if (["rejected", "invalid"].includes(lower(fields["Lead Decision"]))) return false;
  if (["rejected", "invalid"].includes(lower(fields["Email Status"]))) return false;
  return true;
}

export function passedPreSiteQualityGates(record) {
  const fields = record?.fields || {};
  if (lower(fields["Source System"]) !== "overture") return false;
  if (lower(fields["Lead Decision"]) !== "pending_verification") return false;
  if (!text(fields.Email) || lower(fields["Email Status"]) !== "pending_external_verification") return false;
  const validation = text(fields["Email Validation Status"]).toUpperCase().replace(/[ -]+/g, "_");
  if (!["PENDING_EXTERNAL_VERIFICATION", "GOOD", "OK"].includes(validation)) return false;
  if (lower(fields["Email Enrichment Status"]) && lower(fields["Email Enrichment Status"]) !== "found") return false;
  return Number(fields["Lead Score"] || 0) >= 70;
}

export function siteQualityAllowsEmailVerification(record) {
  if (!["overture", "outscraper"].includes(lower(record?.fields?.["Source System"]))) return true;
  return ELIGIBLE_DECISIONS.has(lower(record?.fields?.["Website Quality Decision"]));
}

export function siteQualityCandidates(records, options = {}) {
  const limit = Math.max(1, Math.min(100, Number(options.limit) || 50));
  const scope = lower(options.scope) === "backlog" ? "backlog" : "overture";
  const contactedRecordIds = options.contactedRecordIds instanceof Set ? options.contactedRecordIds : new Set();
  const contactedEmails = options.contactedEmails instanceof Set ? options.contactedEmails : new Set();
  const retryBefore = Date.now() - Math.max(1, Number(options.retryHours) || 12) * 3_600_000;
  return (records || [])
    .filter((record) => scope === "backlog" ? passedHistoricalSiteQualityGates(record) : passedPreSiteQualityGates(record))
    .filter((record) => !contactedRecordIds.has(record.id) && !contactedEmails.has(lower(record.fields?.Email)))
    .filter((record) => {
      const decision = lower(record.fields?.["Website Quality Decision"]);
      if (ELIGIBLE_DECISIONS.has(decision) || decision === "rejected") return false;
      if (options.retryErrors && lower(record.fields?.["Website Quality Status"]) === "retry") return true;
      const checkedAt = Date.parse(text(record.fields?.["Website Quality Checked At"]));
      return !Number.isFinite(checkedAt) || checkedAt < retryBefore;
    })
    .sort((a, b) => String(a.createdTime || "").localeCompare(String(b.createdTime || "")) || a.id.localeCompare(b.id))
    .slice(0, limit)
    .map((record) => ({
      recordId: record.id,
      businessName: text(record.fields?.["Business Name"]),
      category: text(record.fields?.Category),
      website: text(record.fields?.Website),
      websiteAssessment: lower(record.fields?.["Website Assessment"]),
      socialProfiles: socialProfiles(record.fields || {})
    }));
}

export function mechanicalSiteAssessment(result) {
  const website = text(result?.website);
  const socials = Array.isArray(result?.socialProfiles) ? result.socialProfiles.map(text).filter(Boolean) : [];
  if (!website) return socials.length
    ? { score: 0, issues: [], decision: "profile_only_eligible", reason: "PROFILE_ONLY_MINEABLE", needsVision: false }
    : { score: 100, issues: [], decision: "rejected", reason: "NO_MINEABLE_WEB_PRESENCE", needsVision: false };
  const desktop = result.metrics?.desktop || {};
  const mobile = result.metrics?.mobile || {};
  let score = 100;
  const issues = [];
  const add = (condition, points, issue) => { if (condition) { score -= points; issues.push(issue); } };
  add(result.metrics?.responseOk === false || Number(result.metrics?.status || 0) >= 400, 55, "SITE_UNREACHABLE");
  add(Number(desktop.bodyTextLength || 0) < 300, 22, "THIN_CONTENT");
  add(!desktop.hasMainHeading, 8, "NO_MAIN_HEADING");
  add(!desktop.hasContact && !desktop.hasCta, 10, "NO_CLEAR_CONTACT_ACTION");
  add(!desktop.hasServices && !desktop.hasAbout, 8, "NO_BUSINESS_SECTIONS");
  add(mobile.horizontalOverflow === true, 22, "MOBILE_HORIZONTAL_OVERFLOW");
  add(mobile.hasViewportMeta === false, 18, "NO_MOBILE_VIEWPORT");
  const images = Number(desktop.totalImages || 0);
  add(images > 0 && Number(desktop.brokenImages || 0) / images >= 0.25, 18, "BROKEN_IMAGES");
  add(Number(result.metrics?.loadMs || 0) > 8000, 10, "SLOW_LOAD");
  add(result.metrics?.https === false, 6, "NO_HTTPS");
  const normalized = clamp(score);
  return { score: normalized, issues, decision: normalized <= 65 ? "eligible" : "needs_visual_review", reason: normalized <= 65 ? "CURRENT_SITE_TECHNICALLY_WEAK" : "VISUAL_REVIEW_REQUIRED", needsVision: normalized > 65 };
}

function priceForUsage(usage, pricing) {
  const inputTokens = Math.max(0, Number(usage?.input_tokens) || 0);
  const outputTokens = Math.max(0, Number(usage?.output_tokens) || 0);
  const usd = (inputTokens * (Number(pricing?.inputPerMillionUsd) || 0.1) + outputTokens * (Number(pricing?.outputPerMillionUsd) || 0.5)) / 1_000_000;
  return { inputTokens, outputTokens, usd: Number(usd.toFixed(8)) };
}

function visualDecision(visual) {
  const visualScore = clamp(visual?.visualScore);
  const confidence = clamp(visual?.confidence);
  const strong = lower(visual?.classification) === "strong" && visualScore >= 80 && confidence >= 75 && visual?.criticalIssue !== true;
  return strong
    ? { decision: "rejected", reason: "CURRENT_SITE_ALREADY_STRONG", visualScore, confidence }
    : { decision: "eligible", reason: "CURRENT_SITE_IMPROVABLE", visualScore, confidence };
}

function storedFields(now, mechanical, decision, ai = {}) {
  return {
    "Website Quality Status": decision.decision === "rejected" ? "completed" : "eligible",
    "Website Quality Decision": decision.decision,
    "Website Quality Reason": decision.reason,
    "Website Quality Checked At": now.toISOString(),
    "Website Technical Score": mechanical.score,
    "Website Quality Issues JSON": JSON.stringify(mechanical.issues || []),
    "Website Visual Score": decision.visualScore ?? "",
    "Website Visual Confidence": decision.confidence ?? "",
    "Website Quality AI Model": ai.model || "",
    "Website Quality AI Input Tokens": ai.cost?.inputTokens || 0,
    "Website Quality AI Output Tokens": ai.cost?.outputTokens || 0,
    "Website Quality AI Cost USD": ai.cost?.usd || 0,
    "Website Quality AI Summary": text(ai.summary).slice(0, 500)
  };
}

export async function applySiteQualityResults(dependencies, results, options = {}) {
  const tableId = dependencies.config.airtable.rawOutscraperTableId;
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const ids = new Set((results || []).map((item) => text(item?.recordId)).filter(Boolean));
  const fields = ["Business Name", "Category", "Website", "Social Profiles JSON", "Source System", "Lead Decision", "Lead Score", "Email", "Email Status", "Email Enrichment Status", "Email Validation Status"];
  const records = options.records || (typeof dependencies.data.listRecordsByIds === "function"
    ? await dependencies.data.listRecordsByIds(tableId, [...ids], { fields })
    : await dependencies.data.listRecords(tableId, { fields }));
  const byId = new Map(records.filter((record) => ids.has(record.id)).map((record) => [record.id, record]));
  const summary = { success: true, dryRun: Boolean(options.dryRun), received: ids.size, eligible: 0, rejected: 0, aiCalls: 0, aiCostUsd: 0, errors: 0, updated: 0, results: [] };
  for (const result of (results || []).slice(0, 10)) {
    const recordId = text(result?.recordId);
    const record = byId.get(recordId);
    if (!record || !(passedPreSiteQualityGates(record) || passedHistoricalSiteQualityGates(record))) {
      summary.errors += 1;
      summary.results.push({ recordId, outcome: "error", reason: "PREVIOUS_GATES_NOT_PASSED" });
      continue;
    }
    const normalized = { ...result, website: text(record.fields?.Website), socialProfiles: socialProfiles(record.fields || {}) };
    const mechanical = mechanicalSiteAssessment(normalized);
    let decision = mechanical;
    let ai = {};
    try {
      if (mechanical.needsVision && !options.dryRun) {
        summary.aiCalls += 1;
        const response = await dependencies.siteQuality.analyze({ businessName: text(record.fields?.["Business Name"]), category: text(record.fields?.Category), website: text(record.fields?.Website), desktopScreenshot: text(result.desktopScreenshot), mobileScreenshot: text(result.mobileScreenshot), mechanical });
        decision = visualDecision(response.result);
        const cost = priceForUsage(response.usage, dependencies.config.siteQuality.pricing);
        summary.aiCostUsd += cost.usd;
        ai = { model: response.model, cost, summary: response.result?.summary };
      } else if (mechanical.needsVision) decision = { ...mechanical, decision: "would_use_visual_review", reason: "WOULD_USE_VISUAL_REVIEW" };
      if (!options.dryRun) {
        await dependencies.data.updateRecordInTable(tableId, recordId, storedFields(now, mechanical, decision, ai));
        summary.updated += 1;
      }
      if (["eligible", "profile_only_eligible"].includes(decision.decision)) summary.eligible += 1;
      if (decision.decision === "rejected") summary.rejected += 1;
      summary.results.push({ recordId, outcome: decision.decision, reason: decision.reason, mechanicalScore: mechanical.score, aiCostUsd: ai.cost?.usd || 0 });
    } catch (error) {
      summary.errors += 1;
      if (!options.dryRun) {
        await dependencies.data.updateRecordInTable(tableId, recordId, { "Website Quality Status": "retry", "Website Quality Decision": "", "Website Quality Reason": "VISUAL_REVIEW_ERROR", "Website Quality Checked At": now.toISOString(), "Website Quality Error": text(error.message).slice(0, 300) });
        summary.updated += 1;
      }
      summary.results.push({ recordId, outcome: "error", reason: "VISUAL_REVIEW_ERROR", details: text(error.message).slice(0, 300) });
    }
  }
  summary.aiCostUsd = Number(summary.aiCostUsd.toFixed(8));
  return summary;
}
