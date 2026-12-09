import assert from "node:assert/strict";
import test from "node:test";
import { config } from "../server/config.js";
import { applySiteQualityResults, mechanicalSiteAssessment, passedPreSiteQualityGates, siteQualityAllowsEmailVerification, siteQualityCandidates } from "../server/site-quality.js";

function lead(overrides = {}) {
  return { id: "recQuality", createdTime: "2026-11-30T00:00:00Z", fields: {
    "Business Name": "Example Plumbing", Category: "Plumber", Website: "https://example.com",
    "Social Profiles JSON": "[]", "Source System": "overture", "Lead Decision": "pending_verification",
    "Lead Score": 82, Email: "owner@example.com", "Email Status": "pending_external_verification",
    "Email Validation Status": "PENDING_EXTERNAL_VERIFICATION", ...overrides
  } };
}

test("site-quality candidates require every upstream lead and email gate", () => {
  const good = lead();
  assert.equal(passedPreSiteQualityGates(good), true);
  assert.deepEqual(siteQualityCandidates([good]).map((item) => item.recordId), ["recQuality"]);
  assert.equal(passedPreSiteQualityGates(lead({ "Lead Score": 60 })), false);
  assert.equal(passedPreSiteQualityGates(lead({ "Email Status": "enrichment_required" })), false);
  assert.equal(passedPreSiteQualityGates(lead({ "Email Enrichment Status": "not_found" })), false);
  const retry = lead({ "Website Quality Status": "retry", "Website Quality Checked At": new Date().toISOString() });
  assert.equal(siteQualityCandidates([retry]).length, 0);
  assert.equal(siteQualityCandidates([retry], { retryErrors: true }).length, 1);
});

test("historical backlog candidates require an email and exclude contacted leads", () => {
  const historical = lead({
    "Source System": "outscraper",
    "Lead Decision": "approved",
    "Email Status": "verified",
    "Email Validation Status": "OK",
    "Lead Score": ""
  });
  assert.deepEqual(siteQualityCandidates([historical], { scope: "backlog" }).map((item) => item.recordId), ["recQuality"]);
  assert.equal(siteQualityCandidates([historical], { scope: "backlog", contactedRecordIds: new Set([historical.id]) }).length, 0);
  assert.equal(siteQualityCandidates([historical], { scope: "backlog", contactedEmails: new Set(["owner@example.com"]) }).length, 0);
  assert.equal(siteQualityCandidates([lead({ "Source System": "outscraper", Email: "" })], { scope: "backlog" }).length, 0);
});

test("mechanical failures qualify a weak site without spending AI tokens", () => {
  const result = mechanicalSiteAssessment({ website: "http://example.com", metrics: {
    responseOk: true, status: 200, https: false, loadMs: 9000,
    desktop: { bodyTextLength: 120, hasMainHeading: false, hasContact: false, hasCta: false, hasServices: false, hasAbout: false, totalImages: 4, brokenImages: 2 },
    mobile: { horizontalOverflow: true, hasViewportMeta: false }
  } });
  assert.equal(result.decision, "eligible");
  assert.equal(result.needsVision, false);
  assert.ok(result.issues.includes("MOBILE_HORIZONTAL_OVERFLOW"));
});

test("social-only presence remains eligible while no web presence is rejected", () => {
  assert.equal(mechanicalSiteAssessment({ website: "", socialProfiles: ["https://facebook.com/example"], metrics: {} }).decision, "profile_only_eligible");
  assert.equal(mechanicalSiteAssessment({ website: "", socialProfiles: [], metrics: {} }).decision, "rejected");
});

test("Claude is called only for technically healthy sites and actual usage cost is stored", async () => {
  const updates = [];
  const targetedReads = [];
  let calls = 0;
  const records = [lead()];
  const result = await applySiteQualityResults({
    config,
    data: {
      async listRecords() { throw new Error("full-table read must not be used"); },
      async listRecordsByIds(tableId, ids) { targetedReads.push({ tableId, ids }); return records; },
      async updateRecordInTable(tableId, id, fields) { updates.push({ tableId, id, fields }); }
    },
    siteQuality: { async analyze() { calls += 1; return { model: "claude-haiku-5-5", usage: { input_tokens: 3000, output_tokens: 200 }, result: { classification: "strong", visualScore: 88, confidence: 84, criticalIssue: false, summary: "Already polished" } }; } }
  }, [{ recordId: "recQuality", website: "https://example.com", desktopScreenshot: "abc", mobileScreenshot: "def", metrics: {
    responseOk: true, status: 200, https: true, loadMs: 1200,
    desktop: { bodyTextLength: 1200, hasMainHeading: true, hasContact: true, hasCta: true, hasServices: true, hasAbout: true, totalImages: 8, brokenImages: 0 },
    mobile: { horizontalOverflow: false, hasViewportMeta: true }
  } }], { now: new Date("2026-12-01T09:00:00Z") });
  assert.equal(calls, 1);
  assert.deepEqual(targetedReads[0].ids, ["recQuality"]);
  assert.equal(result.rejected, 1);
  assert.equal(updates[0].fields["Website Quality Decision"], "rejected");
  assert.equal(updates[0].fields["Website Quality AI Cost USD"], 0.0004);
});

test("Overture cannot reach paid email verification before the site gate", () => {
  assert.equal(siteQualityAllowsEmailVerification(lead()), false);
  assert.equal(siteQualityAllowsEmailVerification(lead({ "Website Quality Decision": "eligible" })), true);
  assert.equal(siteQualityAllowsEmailVerification({ fields: { "Source System": "outscraper" } }), false);
  assert.equal(siteQualityAllowsEmailVerification({ fields: { "Source System": "outscraper", "Website Quality Decision": "profile_only_eligible" } }), true);
});
