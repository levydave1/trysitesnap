import { chromium } from "playwright";

const endpoint = process.env.SITE_QUALITY_URL || "https://trysitesnap.com/api/overture-leads";
let token = String(process.env.OVERTURE_INGEST_SECRET || "").trim();
const limit = Math.max(1, Math.min(100, Number(process.env.SITE_QUALITY_LIMIT) || 50));
const dryRun = String(process.env.SITE_QUALITY_DRY_RUN || "false").toLowerCase() === "true";
const retryErrors = String(process.env.SITE_QUALITY_RETRY_ERRORS || "false").toLowerCase() === "true";
const scope = String(process.env.SITE_QUALITY_SCOPE || "overture").toLowerCase() === "backlog" ? "backlog" : "overture";
if (!token) throw new Error("OVERTURE_INGEST_SECRET is required");

async function refreshGitHubOidcToken() {
  const requestUrl = String(process.env.ACTIONS_ID_TOKEN_REQUEST_URL || "").trim();
  const requestToken = String(process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN || "").trim();
  if (!requestUrl || !requestToken) return "";
  const url = new URL(requestUrl);
  url.searchParams.set("audience", "sitesnap-overture");
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${requestToken}` },
    signal: AbortSignal.timeout(30_000)
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.value) {
    throw new Error(`GitHub OIDC refresh failed (${response.status})`);
  }
  return String(body.value).trim();
}

async function api(payload) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(120_000)
    });
    const body = await response.json().catch(() => ({}));
    if (response.status === 401 && attempt === 0) {
      const refreshed = await refreshGitHubOidcToken();
      if (refreshed) {
        token = refreshed;
        console.log(JSON.stringify({ stage: "site_quality_auth_refreshed" }));
        continue;
      }
    }
    if (response.status >= 300 && response.status !== 207) throw new Error(`Site-quality API ${response.status}: ${JSON.stringify(body).slice(0, 500)}`);
    return body;
  }
  throw new Error("Site-quality API authentication retry was exhausted");
}

function normalizedUrl(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try { return new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).toString(); } catch { return ""; }
}

async function inspectViewport(browser, url, viewport, label) {
  const context = await browser.newContext({ viewport, userAgent: label === "mobile" ? "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 Chrome/131 Mobile Safari/537.36" : undefined, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const started = Date.now();
  let response;
  try {
    response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 25_000 });
    await page.waitForTimeout(1800);
    const metrics = await page.evaluate(() => {
      const visible = (element) => {
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
      };
      const textOf = (selector) => [...document.querySelectorAll(selector)].filter(visible).map((el) => el.textContent || "").join(" ").toLowerCase();
      const allText = (document.body?.innerText || "").replace(/\s+/g, " ").trim();
      const links = textOf("a,button,input[type=submit]");
      const images = [...document.images].filter(visible);
      return {
        bodyTextLength: allText.length,
        hasViewportMeta: Boolean(document.querySelector('meta[name="viewport"]')),
        horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth + 8,
        totalImages: images.length,
        brokenImages: images.filter((image) => image.complete && image.naturalWidth === 0).length,
        hasMainHeading: Boolean([...document.querySelectorAll("h1")].find(visible)),
        hasContact: /contact|call|phone|email|book|schedule|get a quote|request/.test(links),
        hasCta: /call now|get started|free estimate|book now|request|schedule|quote/.test(links),
        hasServices: /service|what we do|treatment|solution|product/.test(textOf("h1,h2,h3,nav")),
        hasAbout: /about|our team|who we are|why choose/.test(textOf("h1,h2,h3,nav"))
      };
    });
    const screenshot = (await page.screenshot({ type: "jpeg", quality: 58, fullPage: false, animations: "disabled" })).toString("base64");
    return { metrics, screenshot, status: response?.status() || 0, finalUrl: page.url(), loadMs: Date.now() - started };
  } finally {
    await context.close();
  }
}

async function inspectLead(browser, lead) {
  const url = normalizedUrl(lead.website);
  if (!url) return { recordId: lead.recordId, website: "", socialProfiles: lead.socialProfiles || [], metrics: {} };
  try {
    const desktop = await inspectViewport(browser, url, { width: 1280, height: 800 }, "desktop");
    const mobile = await inspectViewport(browser, url, { width: 390, height: 780 }, "mobile");
    return {
      recordId: lead.recordId,
      website: url,
      socialProfiles: lead.socialProfiles || [],
      metrics: {
        responseOk: desktop.status >= 200 && desktop.status < 400,
        status: desktop.status,
        https: desktop.finalUrl.startsWith("https://"),
        loadMs: Math.max(desktop.loadMs, mobile.loadMs),
        desktop: desktop.metrics,
        mobile: mobile.metrics
      },
      desktopScreenshot: desktop.screenshot,
      mobileScreenshot: mobile.screenshot
    };
  } catch (error) {
    return { recordId: lead.recordId, website: url, socialProfiles: lead.socialProfiles || [], metrics: { responseOk: false, status: 0, https: url.startsWith("https://"), loadMs: 25_000, error: String(error?.message || error).slice(0, 300), desktop: {}, mobile: {} } };
  }
}

const candidates = await api({ action: "site_quality_candidates", limit, retry_errors: retryErrors, scope });
console.log(JSON.stringify({ stage: "site_quality_candidates", scope, selected: candidates.count || 0, dryRun }));
if (!candidates.leads?.length) process.exit(0);
const browser = await chromium.launch({ headless: true });
const totals = { eligible: 0, rejected: 0, aiCalls: 0, aiCostUsd: 0, errors: 0, updated: 0 };
async function applyInspections(inspections) {
  if (!inspections.length) return;
  const applied = await api({ action: "site_quality_results", dry_run: dryRun, results: inspections });
  for (const key of Object.keys(totals)) totals[key] += Number(applied[key] || 0);
  const appliedById = new Map((applied.results || []).map((result) => [result.recordId, result]));
  for (const inspection of inspections) {
    const result = appliedById.get(inspection.recordId) || {};
    console.log(JSON.stringify({ stage: "site_quality_result", recordId: inspection.recordId, outcome: result.outcome, reason: result.reason, details: result.details || "", aiCostUsd: result.aiCostUsd || 0 }));
  }
}
try {
  const pending = [];
  for (const lead of candidates.leads) {
    pending.push(await inspectLead(browser, lead));
    if (pending.length >= 5) await applyInspections(pending.splice(0));
  }
  await applyInspections(pending);
} finally {
  await browser.close();
}
console.log(JSON.stringify({ stage: "site_quality_complete", scope, selected: candidates.count, ...totals, aiCostUsd: Number(totals.aiCostUsd.toFixed(8)), dryRun }));
