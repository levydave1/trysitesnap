function text(value, fallback = "") {
  return String(value ?? fallback).trim();
}

function decodeEntities(value) {
  return text(value)
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
}

function stripMarkup(value) {
  return decodeEntities(String(value || "").replace(/<script\b[\s\S]*?<\/script>/gi, " ").replace(/<style\b[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function privateHostname(hostname) {
  const host = text(hostname).toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return true;
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) return true;
  const match = host.match(/^172\.(\d+)\./);
  if (match && Number(match[1]) >= 16 && Number(match[1]) <= 31) return true;
  return host === "::1" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80:");
}

export function safeRemoteUrl(value, base) {
  try {
    const url = new URL(decodeEntities(value), base);
    if (!new Set(["http:", "https:"]).has(url.protocol) || privateHostname(url.hostname)) return "";
    url.hash = "";
    return url.toString();
  } catch {
    return "";
  }
}

function highResolutionImageUrl(value) {
  try {
    const url = new URL(value);
    if (/(?:^|\.)wixstatic\.com$/i.test(url.hostname) && /\/v1\//i.test(url.pathname)) {
      url.pathname = url.pathname.split(/\/v1\//i)[0];
      url.search = "";
    }
    if (/(?:^|\.)squarespace-cdn\.com$|^static\d*\.squarespace\.com$/i.test(url.hostname)) {
      const format = url.searchParams.get("format");
      if (format && /^\d+w$/i.test(format)) url.searchParams.set("format", "1800w");
    }
    return url.toString();
  } catch {
    return value;
  }
}

function tagAttributes(tag) {
  const output = {};
  const pattern = /([:\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  let match;
  while ((match = pattern.exec(tag))) output[match[1].toLowerCase()] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? "");
  return output;
}

function srcsetUrl(value, base) {
  if (!text(value)) return "";
  const choices = text(value).split(",").map((part) => {
    const [rawUrl, descriptor = ""] = part.trim().split(/\s+/, 2);
    const weight = Number(descriptor.replace(/[^0-9.]/g, "")) || 0;
    return { url: safeRemoteUrl(rawUrl, base), weight };
  }).filter((item) => item.url);
  return choices.sort((left, right) => right.weight - left.weight)[0]?.url || "";
}

function rejectPhotoUrl(url, alt = "") {
  const normalizedUrl = text(url).toLowerCase();
  const combined = `${normalizedUrl} ${alt}`.toLowerCase();
  return /\.(?:svg|ico)(?:[?#]|$)/.test(normalizedUrl)
    || /favicon|sprite|payment|social[-_ ]?icon|google[-_ ]?badge|review[-_ ]?us|tracking|pixel\.gif|sloppyframe|editor-elements-library|placeholder|spacer\.gif|transparent\.png/.test(combined)
    || /\/quality_auto\//.test(normalizedUrl);
}

function pageTitle(html) {
  return stripMarkup(html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] || "").slice(0, 180);
}

function pageHeadings(html) {
  return [...html.matchAll(/<h[1-4]\b[^>]*>([\s\S]*?)<\/h[1-4]>/gi)]
    .map((match) => stripMarkup(match[1]).slice(0, 180))
    .filter(Boolean)
    .filter((value, index, values) => values.indexOf(value) === index)
    .slice(0, 30);
}

function imageKind(value) {
  const input = text(value).toLowerCase();
  if (/logo|brandmark|wordmark/.test(input)) return "logo";
  if (/testimonial|thank[-_ ]?you|customer[-_ ]?(?:letter|note)|review[-_ ]?(?:letter|image)|certificate|flyer|scanned?[-_ ]?(?:page|document)/.test(input)) return "document";
  if (/storefront|store front|exterior|building|location|office front|shop front/.test(input)) return "storefront";
  if (/team|staff|crew|owner|our people|employee/.test(input)) return "team";
  if (/showroom|interior|inside|salon|restaurant|dining|studio|office|store/.test(input)) return "interior";
  if (/project|installation|repair|service|working|job site|before|after/.test(input)) return "service_work";
  if (/product|supply|supplies|shelf|menu|dish|food|fixture|equipment/.test(input)) return "product";
  return "unknown";
}

function sourceScore(source) {
  return ({ existing_website: 100, google_business: 82, official_social: 72, web_research: 48, stock: 20 })[source] || 30;
}

function heuristicScore(candidate) {
  const kindBonus = ({ storefront: 34, team: 30, service_work: 26, interior: 22, product: 18, unknown: 0 })[candidate.kind] || 0;
  const context = `${candidate.alt} ${candidate.context} ${candidate.url}`.toLowerCase();
  const penalty = /logo|icon|favicon|sprite|badge|payment/.test(context) ? 120 : 0;
  return sourceScore(candidate.source) + kindBonus - penalty;
}

function normalizeCandidate(candidate, index) {
  const kind = candidate.kind || imageKind(`${candidate.alt || ""} ${candidate.context || ""} ${candidate.url || ""}`);
  const normalized = {
    id: candidate.id || `image_${String(index + 1).padStart(2, "0")}`,
    url: text(candidate.url),
    source: text(candidate.source, "web_research"),
    pageUrl: text(candidate.pageUrl),
    alt: text(candidate.alt).slice(0, 220),
    context: text(candidate.context).slice(0, 500),
    width: Number(candidate.width) || null,
    height: Number(candidate.height) || null,
    kind
  };
  return { ...normalized, heuristicScore: heuristicScore(normalized) };
}

function extractImages(html, pageUrl, source = "existing_website") {
  const output = [];
  const title = pageTitle(html);
  const metaPattern = /<meta\b[^>]*(?:property|name)\s*=\s*["'](?:og:image|twitter:image)["'][^>]*>/gi;
  for (const match of html.matchAll(metaPattern)) {
    const attributes = tagAttributes(match[0]);
    const url = safeRemoteUrl(attributes.content, pageUrl);
    if (url && !rejectPhotoUrl(url, title)) output.push({ url, source, pageUrl, alt: title, context: `Page preview image for ${title}` });
  }
  const imagePattern = /<img\b[^>]*>/gi;
  for (const match of html.matchAll(imagePattern)) {
    const attributes = tagAttributes(match[0]);
    const url = srcsetUrl(attributes.srcset || attributes["data-srcset"], pageUrl)
      || safeRemoteUrl(attributes["data-src"] || attributes["data-lazy-src"] || attributes["data-original"] || attributes.src, pageUrl);
    const alt = text(attributes.alt || attributes.title);
    if (!url || rejectPhotoUrl(url, alt)) continue;
    const start = Math.max(0, match.index - 260);
    const end = Math.min(html.length, match.index + match[0].length + 260);
    output.push({
      url,
      source,
      pageUrl,
      alt,
      context: `${title}. ${stripMarkup(html.slice(start, end))}`.slice(0, 500),
      width: Number(attributes.width) || null,
      height: Number(attributes.height) || null
    });
  }
  const cssPattern = /url\(\s*["']?([^"')]+)["']?\s*\)/gi;
  for (const match of html.matchAll(cssPattern)) {
    const url = safeRemoteUrl(match[1], pageUrl);
    if (!url || rejectPhotoUrl(url, title) || !/\.(?:jpe?g|png|webp)(?:[?#]|$)/i.test(url)) continue;
    output.push({ url, source, pageUrl, alt: title, context: `Background image on ${title}` });
  }
  return output;
}

function extractVideos(html, pageUrl) {
  const output = [];
  const title = pageTitle(html);
  const pageHost = new URL(pageUrl).hostname;
  const addVideo = (rawUrl, attributes = {}) => {
    const url = safeRemoteUrl(text(rawUrl).replace(/\\\//g, "/"), pageUrl).replace(/^http:/i, "https:");
    if (!url || !/\.(?:mp4|webm)(?:[?#]|$)/i.test(url)) return;
    if (new URL(url).hostname !== pageHost) return;
    output.push({
      url,
      source: "existing_website",
      pageUrl,
      description: `${title || "Official website"} hero video`,
      poster: text(attributes.poster) ? safeRemoteUrl(attributes.poster, pageUrl) : "",
      width: Number(attributes.width) || null,
      height: Number(attributes.height) || null
    });
  };
  for (const match of html.matchAll(/<video\b([^>]*)>([\s\S]*?)<\/video>/gi)) {
    const attributes = tagAttributes(`<video ${match[1]}>`);
    addVideo(attributes.src || attributes["data-src"], attributes);
    for (const source of match[2].matchAll(/<source\b[^>]*>/gi)) {
      const sourceAttributes = tagAttributes(source[0]);
      addVideo(sourceAttributes.src || sourceAttributes["data-src"], attributes);
    }
  }
  for (const match of html.matchAll(/<video\b[^>]*\/>/gi)) {
    const attributes = tagAttributes(match[0]);
    addVideo(attributes.src || attributes["data-src"], attributes);
  }
  const decodedHtml = decodeEntities(html).replace(/\\\//g, "/");
  for (const match of decodedHtml.matchAll(/https?:\/\/[^\s"'<>]+?\.(?:mp4|webm)(?:\?[^\s"'<>]*)?/gi)) addVideo(match[0]);
  return output;
}

function relevantInternalLinks(html, pageUrl, limit) {
  const base = new URL(pageUrl);
  const candidates = [];
  for (const match of html.matchAll(/<a\b[^>]*href\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi)) {
    const url = safeRemoteUrl(match[1] || match[2] || match[3], pageUrl);
    if (!url) continue;
    const parsed = new URL(url);
    if (parsed.hostname !== base.hostname) continue;
    const hint = `${parsed.pathname} ${stripMarkup(match[4])}`.toLowerCase();
    if (!/about|service|gallery|photo|portfolio|project|team|store|showroom|menu|work/.test(hint)) continue;
    candidates.push(url);
  }
  return [...new Set(candidates)].slice(0, limit);
}

async function fetchWebsitePage(url, fetchImpl, timeoutMs) {
  const response = await fetchImpl(url, {
    redirect: "follow",
    headers: { "User-Agent": "Mozilla/5.0 (compatible; SiteSnapPreview/1.0; +https://trysitesnap.com)" },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!response.ok || !/text\/html|application\/xhtml/i.test(response.headers.get("content-type") || "text/html")) return null;
  const html = (await response.text()).slice(0, 1_500_000);
  return { url: response.url || url, html };
}

export async function discoverWebsiteEvidence(website, { fetchImpl = fetch, maxPages = 4, timeoutMs = 12000 } = {}) {
  const startUrl = safeRemoteUrl(website);
  if (!startUrl) return { images: [], videos: [], pages: [] };
  let home;
  try {
    home = await fetchWebsitePage(startUrl, fetchImpl, timeoutMs);
  } catch {
    return { images: [], videos: [], pages: [] };
  }
  if (!home) return { images: [], videos: [], pages: [] };
  const pages = [home];
  const links = relevantInternalLinks(home.html, home.url, Math.max(0, maxPages - 1));
  const extras = await Promise.allSettled(links.map((url) => fetchWebsitePage(url, fetchImpl, timeoutMs)));
  for (const item of extras) if (item.status === "fulfilled" && item.value) pages.push(item.value);
  const output = pages.flatMap((page) => extractImages(page.html, page.url));
  const videoOutput = pages.flatMap((page) => extractVideos(page.html, page.url));
  const unique = [];
  const seen = new Set();
  for (const candidate of output) {
    const key = candidate.url.replace(/[#].*$/, "");
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(candidate);
  }
  return {
    images: unique.slice(0, 40),
    videos: videoOutput.filter((candidate, index, values) => (
      values.findIndex((item) => item.url.replace(/[#].*$/, "") === candidate.url.replace(/[#].*$/, "")) === index
    )).slice(0, 4),
    pages: pages.map((page) => ({
      title: pageTitle(page.html),
      url: page.url,
      headings: pageHeadings(page.html),
      content: stripMarkup(page.html).slice(0, 16000)
    })).filter((page) => page.content)
  };
}

export async function discoverWebsiteImageCandidates(website, options = {}) {
  const evidence = await discoverWebsiteEvidence(website, options);
  return evidence.images;
}

export function buildImageCandidates({ facts = {}, research = {}, stock = {}, websiteCandidates = [] } = {}) {
  const raw = [];
  if (/^https:\/\//i.test(text(facts.mainPhoto))) raw.push({ url: facts.mainPhoto, source: "google_business", alt: `${facts.businessName || "Business"} Google Business main photo`, context: `${facts.category || ""} ${facts.city || ""}` });
  raw.push(...websiteCandidates);
  if (!websiteCandidates.length) {
    for (const url of research.images || []) raw.push({ url, source: "web_research", alt: `${facts.businessName || "Business"} research image`, context: facts.website || "" });
  }
  for (const photo of stock.photos || []) {
    const url = photo.src?.large || photo.src?.landscape;
    if (url) raw.push({ url, source: "stock", alt: photo.alt || `${facts.category || "Business"} stock image`, width: photo.width, height: photo.height, context: "Pexels stock photo" });
  }
  const unique = [];
  const seen = new Set();
  for (const candidate of raw) {
    const sourceUrl = safeRemoteUrl(candidate.url).replace(/^http:/i, "https:");
    if (!sourceUrl || rejectPhotoUrl(sourceUrl, candidate.alt)) continue;
    const url = highResolutionImageUrl(sourceUrl);
    const upgraded = url !== sourceUrl;
    const key = url.replace(/[?#].*$/, "");
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({
      ...candidate,
      url,
      width: upgraded ? null : candidate.width,
      height: upgraded ? null : candidate.height
    });
  }
  return unique.map(normalizeCandidate).filter((candidate) => candidate.kind !== "logo").sort((left, right) => right.heuristicScore - left.heuristicScore).slice(0, 40);
}

export function visionCandidates(candidates, limit = 6) {
  const authentic = candidates.filter((candidate) => candidate.source !== "stock");
  const cap = Math.max(1, Math.min(6, Number(limit) || 6));
  if (authentic.length <= cap) return authentic;

  // Sample across the ranked official set instead of paying to inspect every image
  // or only inspecting the first gallery cluster. This keeps vision spend bounded
  // while still reaching later team/work photos on image-heavy sites.
  const selected = [];
  const seen = new Set();
  const stride = authentic.length / cap;
  for (let index = 0; index < cap; index += 1) {
    const candidate = authentic[Math.floor(index * stride)];
    if (!candidate || seen.has(candidate.id)) continue;
    selected.push(candidate);
    seen.add(candidate.id);
  }
  for (const candidate of authentic) {
    if (selected.length >= cap) break;
    if (seen.has(candidate.id)) continue;
    selected.push(candidate);
    seen.add(candidate.id);
  }
  return selected;
}

function visionById(vision) {
  return new Map((vision?.results || []).filter((item) => item && item.id).map((item) => [text(item.id), item]));
}

function roleScore(candidate, role) {
  const vision = candidate.vision || {};
  const type = text(vision.imageType || candidate.kind).toLowerCase();
  const numericScore = (value, fallback) => {
    const numeric = Number(value);
    return Math.max(0, Math.min(100, Number.isFinite(numeric) ? numeric : fallback));
  };
  const quality = numericScore(vision.qualityScore, 50);
  const businessSpecific = numericScore(vision.businessSpecific, candidate.source === "existing_website" ? 65 : 30);
  const genericPenalty = vision.looksGeneric === true ? 42 : 0;
  const invalidPenalty = vision.isLogo === true
    || vision.isScreenshot === true
    || vision.isMap === true
    || vision.isDocument === true
    || vision.isTextHeavy === true
    || type === "document"
    ? 500
    : 0;
  const roleValue = numericScore(vision[`${role}Score`], 45);
  const typeBonus = role === "hero"
    ? ({ storefront: 55, team: 42, service_work: 34, interior: 28, product: 12, unknown: 0 })[type] || 0
    : role === "about"
      ? ({ team: 50, storefront: 42, interior: 38, service_work: 22, product: 12, unknown: 0 })[type] || 0
      : ({ service_work: 45, product: 38, interior: 24, team: 18, storefront: 12, unknown: 0 })[type] || 0;
  return sourceScore(candidate.source) + typeBonus + quality * 0.2 + businessSpecific * 0.35 + roleValue * 0.35 - genericPenalty - invalidPenalty;
}

function visionRejectsCandidate(candidate) {
  const vision = candidate.vision;
  if (!vision) return false;
  const quality = Number(vision.qualityScore);
  const businessSpecific = Number(vision.businessSpecific);
  const imageType = text(vision.imageType).toLowerCase();
  const description = text(vision.description).toLowerCase();
  return vision.isLogo === true
    || vision.isScreenshot === true
    || vision.isMap === true
    || vision.isDocument === true
    || vision.isTextHeavy === true
    || imageType === "document"
    || (Number.isFinite(quality) && quality < 25)
    || (candidate.source !== "stock" && Number.isFinite(businessSpecific) && businessSpecific < 25)
    || (candidate.source !== "stock" && imageType === "generic")
    || /\b(?:blank|empty|placeholder|unusable)\b|no (?:visible )?content|not discernible|out of focus|heavily blurred|no .{0,80}connection to (?:the )?(?:business|company)|purely decorative|stock-style/.test(description);
}

function publicCandidate(candidate, role) {
  if (!candidate) return null;
  return {
    id: candidate.id,
    role,
    url: candidate.url,
    source: candidate.source,
    width: candidate.width,
    height: candidate.height,
    imageType: text(candidate.vision?.imageType || candidate.kind, "unknown"),
    description: text(candidate.vision?.description || candidate.alt || candidate.context).slice(0, 240),
    pageUrl: candidate.pageUrl || ""
  };
}

export function buildImageAssetManifest(candidates, vision = null, { logo = "" } = {}) {
  const analyses = visionById(vision);
  const failedIds = new Set(Array.isArray(vision?.failedIds) ? vision.failedIds : []);
  const hasVisionRun = analyses.size > 0 || failedIds.size > 0;
  const enriched = candidates.map((candidate) => ({
    ...candidate,
    vision: analyses.get(candidate.id) || null,
    visionFailed: failedIds.has(candidate.id),
    unverifiedResearch: hasVisionRun && candidate.source === "web_research" && !analyses.has(candidate.id),
    unverifiedAuthentic: hasVisionRun && candidate.source !== "stock" && !analyses.has(candidate.id)
  }));
  const usable = enriched.filter((candidate) => !candidate.visionFailed && !candidate.unverifiedResearch && !candidate.unverifiedAuthentic && !visionRejectsCandidate(candidate) && roleScore(candidate, "hero") > -100);
  const authentic = usable.filter((candidate) => candidate.source !== "stock");
  const stock = usable.filter((candidate) => candidate.source === "stock");
  const ranked = (items, role) => [...items].sort((left, right) => roleScore(right, role) - roleScore(left, role));
  const heroResolutionEligible = (candidate) => (
    (!candidate.width || candidate.width >= 1200)
    && (!candidate.height || candidate.height >= 600)
  );
  const authenticHero = authentic.filter(heroResolutionEligible);
  const stockHero = stock.filter(heroResolutionEligible);
  const hero = ranked(authenticHero.length ? authenticHero : stockHero, "hero")[0] || null;
  const used = new Set(hero ? [hero.url] : []);
  const about = ranked(authentic.filter((candidate) => !used.has(candidate.url)), "about")[0] || null;
  if (about) used.add(about.url);
  const services = [];
  for (const candidate of [...ranked(authentic.filter((item) => !used.has(item.url)), "service"), ...ranked(stock, "service")]) {
    if (used.has(candidate.url)) continue;
    used.add(candidate.url);
    services.push(candidate);
    if (services.length >= 4) break;
  }
  const stockFallbacks = ranked(stock.filter((candidate) => !used.has(candidate.url)), "service").slice(0, 4);
  return {
    logo: /^https:\/\//i.test(text(logo)) ? text(logo) : "",
    hero: publicCandidate(hero, "hero"),
    about: publicCandidate(about, "about"),
    services: services.map((candidate) => publicCandidate(candidate, "service")),
    stockFallbacks: stockFallbacks.map((candidate) => publicCandidate(candidate, "stock_fallback")),
    counts: {
      total: candidates.length,
      existingWebsite: candidates.filter((candidate) => candidate.source === "existing_website").length,
      googleBusiness: candidates.filter((candidate) => candidate.source === "google_business").length,
      webResearch: candidates.filter((candidate) => candidate.source === "web_research").length,
      stock: candidates.filter((candidate) => candidate.source === "stock").length,
      visionAnalyzed: analyses.size,
      visionFailed: failedIds.size,
      unverifiedResearchExcluded: enriched.filter((candidate) => candidate.unverifiedResearch).length,
      unverifiedAuthenticExcluded: enriched.filter((candidate) => candidate.unverifiedAuthentic).length,
      smallHeroExcluded: usable.filter((candidate) => !heroResolutionEligible(candidate)).length
    }
  };
}

export function orderedManifestImages(manifest) {
  return [manifest?.hero, manifest?.about, ...(manifest?.services || []), ...(manifest?.stockFallbacks || [])]
    .filter(Boolean)
    .map((item) => item.url)
    .filter(Boolean);
}
