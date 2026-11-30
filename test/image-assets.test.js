import assert from "node:assert/strict";
import test from "node:test";
import {
  buildImageAssetManifest,
  buildImageCandidates,
  discoverWebsiteEvidence,
  discoverWebsiteImageCandidates,
  visionCandidates
} from "../server/image-assets.js";

test("website image discovery extracts real page assets and skips logos", async () => {
  const pages = new Map([
    ["https://example.com/", `<!doctype html><html><head><title>Acme Plumbing</title><meta property="og:image" content="/storefront.jpg"></head><body><img src="/logo.svg" alt="Acme logo"><img data-src="/team.jpg" alt="Our plumbing team"><img src="/quality_auto/broken.jpg"><img src="https://static.parastorage.com/services/editor-elements-library/sloppyframe.png"><a href="/services">Services</a></body></html>`],
    ["https://example.com/services", `<!doctype html><html><head><title>Services</title></head><body><h1>Drain repair</h1><img srcset="/repair-small.jpg 400w, /repair-large.jpg 1200w" alt="Technician repairing a drain"></body></html>`]
  ]);
  const images = await discoverWebsiteImageCandidates("https://example.com", {
    fetchImpl: async (url) => new Response(pages.get(String(url)), { status: pages.has(String(url)) ? 200 : 404, headers: { "Content-Type": "text/html" } })
  });
  assert.deepEqual(images.map((item) => item.url).sort(), [
    "https://example.com/repair-large.jpg",
    "https://example.com/storefront.jpg",
    "https://example.com/team.jpg"
  ]);
});

test("website evidence includes official page copy for the brief", async () => {
  const pages = new Map([
    ["https://example.com/", `<!doctype html><html><head><title>Acme Coverage</title></head><body><h1>Acme Coverage</h1><p>Medicare Advantage Plans and Medicare Part D Plans.</p><a href="/about">About Us</a></body></html>`],
    ["https://example.com/about", `<!doctype html><html><head><title>About Acme Coverage</title></head><body><p>Independent guidance for Florida families.</p></body></html>`]
  ]);
  const evidence = await discoverWebsiteEvidence("https://example.com", {
    fetchImpl: async (url) => new Response(pages.get(String(url)), { status: pages.has(String(url)) ? 200 : 404, headers: { "Content-Type": "text/html" } })
  });
  assert.equal(evidence.pages.length, 2);
  assert.deepEqual(evidence.pages[0].headings, ["Acme Coverage"]);
  assert.match(evidence.pages[0].content, /Medicare Advantage Plans/);
  assert.match(evidence.pages[1].content, /Florida families/);
});

test("website evidence extracts a direct official hero video but rejects third-party video URLs", async () => {
  const html = `<!doctype html><html><head><title>Acme Med Spa</title></head><body>
    <div data-settings="{&quot;background_video_link&quot;:&quot;https:\/\/example.com\/uploads\/homepage-header.mp4&quot;}"></div>
    <video autoplay muted loop playsinline poster="/hero.jpg"><source src="/uploads/official-header.mp4" type="video/mp4"><source src="https://video.example.net/untrusted.mp4"></video>
  </body></html>`;
  const evidence = await discoverWebsiteEvidence("https://example.com", {
    fetchImpl: async () => new Response(html, { status: 200, headers: { "Content-Type": "text/html" } })
  });
  assert.equal(evidence.videos.length, 2);
  assert.equal(evidence.videos[0].url, "https://example.com/uploads/official-header.mp4");
  assert.equal(evidence.videos[0].poster, "https://example.com/hero.jpg");
  assert.equal(evidence.videos[1].url, "https://example.com/uploads/homepage-header.mp4");
});

test("Wix thumbnails are upgraded to the original media asset before ranking", () => {
  const thumbnail = "https://static.wixstatic.com/media/photo~mv2.jpg/v1/fill/w_313,h_312,q_90,enc_avif,quality_auto/photo~mv2.jpg";
  const candidates = buildImageCandidates({
    websiteCandidates: [{ url: thumbnail, source: "existing_website", alt: "Real salon work", width: 313, height: 312 }]
  });
  assert.equal(candidates[0].url, "https://static.wixstatic.com/media/photo~mv2.jpg");
  assert.equal(candidates[0].width, null);
  assert.equal(candidates[0].height, null);
});

test("vision review stays capped at six and samples across an image-heavy official site", () => {
  const candidates = buildImageCandidates({
    websiteCandidates: Array.from({ length: 24 }, (_, index) => ({
      url: `https://example.com/photo-${String(index + 1).padStart(2, "0")}.jpg`,
      source: "existing_website",
      alt: "official business photo"
    }))
  });
  const selected = visionCandidates(candidates, 20);
  assert.equal(selected.length, 6);
  assert.deepEqual(selected.map((candidate) => candidate.url), [1, 5, 9, 13, 17, 21].map((number) => `https://example.com/photo-${String(number).padStart(2, "0")}.jpg`));
});

test("asset manifest makes an authentic storefront the hero and keeps stock as fallback", () => {
  const candidates = buildImageCandidates({
    facts: {
      businessName: "Acme Plumbing",
      category: "Plumber",
      mainPhoto: "https://google.example/generic-faucet.jpg"
    },
    websiteCandidates: [
      { url: "https://example.com/storefront.jpg", source: "existing_website", alt: "Acme storefront" },
      { url: "https://example.com/team.jpg", source: "existing_website", alt: "Our team" }
    ],
    stock: { photos: [{ src: { large: "https://images.pexels.com/plumber.jpg" }, alt: "plumber", width: 1200, height: 800 }] }
  });
  const selected = visionCandidates(candidates);
  const byUrl = new Map(selected.map((candidate) => [candidate.url, candidate.id]));
  const manifest = buildImageAssetManifest(candidates, { results: [
    { id: byUrl.get("https://example.com/storefront.jpg"), imageType: "storefront", businessSpecific: 98, qualityScore: 90, heroScore: 98, aboutScore: 80, serviceScore: 35, looksGeneric: false },
    { id: byUrl.get("https://example.com/team.jpg"), imageType: "team", businessSpecific: 90, qualityScore: 85, heroScore: 78, aboutScore: 96, serviceScore: 45, looksGeneric: false },
    { id: byUrl.get("https://google.example/generic-faucet.jpg"), imageType: "generic", businessSpecific: 5, qualityScore: 80, heroScore: 20, aboutScore: 10, serviceScore: 45, looksGeneric: true }
  ] });
  assert.equal(manifest.hero.url, "https://example.com/storefront.jpg");
  assert.equal(manifest.about.url, "https://example.com/team.jpg");
  assert.ok(manifest.services.some((item) => item.source === "stock"));
});

test("asset manifest rejects failed and visibly unusable official images and fills with stock", () => {
  const candidates = buildImageCandidates({
    websiteCandidates: [
      { url: "https://example.com/storefront.jpg", source: "existing_website", alt: "storefront" },
      { url: "https://example.com/blurred.jpg", source: "existing_website", alt: "salon interior" },
      { url: "https://example.com/unreachable.jpg", source: "existing_website", alt: "service photo" }
    ],
    stock: { photos: [{ src: { large: "https://images.pexels.com/good-stock.jpg" }, alt: "salon work" }] }
  });
  const byUrl = new Map(candidates.map((candidate) => [candidate.url, candidate.id]));
  const manifest = buildImageAssetManifest(candidates, {
    results: [
      { id: byUrl.get("https://example.com/storefront.jpg"), imageType: "storefront", qualityScore: 90, heroScore: 95, description: "Clear storefront" },
      { id: byUrl.get("https://example.com/blurred.jpg"), imageType: "interior", qualityScore: 0, serviceScore: 80, description: "Heavily blurred and out of focus" }
    ],
    failedIds: [byUrl.get("https://example.com/unreachable.jpg")]
  });
  assert.equal(manifest.hero.url, "https://example.com/storefront.jpg");
  assert.ok(manifest.services.some((item) => item.source === "stock"));
  assert.ok(!manifest.services.some((item) => /blurred|unreachable/.test(item.url)));
  assert.equal(manifest.counts.visionFailed, 1);
});

test("asset manifest never promotes a known small image into the Hero", () => {
  const candidates = buildImageCandidates({
    websiteCandidates: [
      { url: "https://example.com/small-work.jpg", source: "existing_website", alt: "service work", width: 640, height: 480 },
      { url: "https://example.com/large-work.jpg", source: "existing_website", alt: "service work", width: 1800, height: 1200 }
    ]
  });
  const byUrl = new Map(candidates.map((candidate) => [candidate.url, candidate.id]));
  const manifest = buildImageAssetManifest(candidates, { results: [
    { id: byUrl.get("https://example.com/small-work.jpg"), imageType: "service_work", businessSpecific: 95, qualityScore: 95, heroScore: 99, description: "Sharp business work" },
    { id: byUrl.get("https://example.com/large-work.jpg"), imageType: "service_work", businessSpecific: 80, qualityScore: 85, heroScore: 85, description: "Sharp business work" }
  ] });
  assert.equal(manifest.hero.url, "https://example.com/large-work.jpg");
  assert.equal(manifest.counts.smallHeroExcluded, 1);
});

test("asset manifest rejects a real but visibly unrelated official-site photo", () => {
  const candidates = buildImageCandidates({
    websiteCandidates: [
      { url: "https://example.com/couple.jpg", source: "existing_website", alt: "couple outside" },
      { url: "https://example.com/treatment.jpg", source: "existing_website", alt: "laser treatment room" }
    ],
    stock: { photos: [{ src: { large: "https://images.pexels.com/clinic.jpg" }, alt: "medical spa clinic" }] }
  });
  const byUrl = new Map(candidates.map((candidate) => [candidate.url, candidate.id]));
  const manifest = buildImageAssetManifest(candidates, { results: [
    { id: byUrl.get("https://example.com/couple.jpg"), imageType: "team", businessSpecific: 5, qualityScore: 90, heroScore: 70, description: "Formal couple with no visible connection to the business" },
    { id: byUrl.get("https://example.com/treatment.jpg"), imageType: "service_work", businessSpecific: 75, qualityScore: 82, heroScore: 80, description: "Treatment room from the business" }
  ] });
  assert.equal(manifest.hero.url, "https://example.com/treatment.jpg");
  assert.ok(!JSON.stringify(manifest).includes("couple.jpg"));
});

test("asset manifest rejects testimonial letters and other text-heavy documents", () => {
  const candidates = buildImageCandidates({
    websiteCandidates: [
      { url: "http://example.com/agent.jpg", source: "existing_website", alt: "insurance agent" },
      { url: "https://example.com/thank-you-letter.jpg", source: "existing_website", alt: "client testimonial" }
    ],
    stock: { photos: [{ src: { large: "https://images.pexels.com/insurance-consultation.jpg" }, alt: "insurance consultation" }] }
  });
  assert.ok(candidates.some((candidate) => candidate.url === "https://example.com/agent.jpg"));
  const byUrl = new Map(candidates.map((candidate) => [candidate.url, candidate.id]));
  const manifest = buildImageAssetManifest(candidates, { results: [
    { id: byUrl.get("https://example.com/agent.jpg"), imageType: "team", businessSpecific: 85, qualityScore: 88, heroScore: 82, aboutScore: 95, serviceScore: 30, description: "Insurance agent in the office" },
    { id: byUrl.get("https://example.com/thank-you-letter.jpg"), imageType: "document", isDocument: true, isTextHeavy: true, businessSpecific: 90, qualityScore: 85, heroScore: 90, aboutScore: 90, serviceScore: 95, description: "Handwritten customer thank-you letter" }
  ] });
  assert.ok(!JSON.stringify(manifest).includes("thank-you-letter"));
  assert.ok(manifest.services.some((item) => item.source === "stock"));
});

test("asset manifest excludes official images skipped by a partial vision run", () => {
  const candidates = buildImageCandidates({
    websiteCandidates: [
      { url: "https://example.com/verified-team.jpg", source: "existing_website", alt: "team" },
      { url: "https://example.com/unreviewed-letter.jpg", source: "existing_website", alt: "testimonial" }
    ],
    stock: { photos: [{ src: { large: "https://images.pexels.com/insurance-office.jpg" }, alt: "insurance office" }] }
  });
  const team = candidates.find((candidate) => candidate.url.includes("verified-team"));
  const manifest = buildImageAssetManifest(candidates, { results: [
    { id: team.id, imageType: "team", businessSpecific: 90, qualityScore: 90, heroScore: 90, aboutScore: 95, serviceScore: 30, description: "Verified business team" }
  ] });
  assert.ok(!JSON.stringify(manifest).includes("unreviewed-letter"));
  assert.ok(manifest.services.some((item) => item.source === "stock"));
  assert.equal(manifest.counts.unverifiedAuthenticExcluded, 1);
});

test("official website assets suppress riskier Tavily research images", () => {
  const candidates = buildImageCandidates({
    research: { images: ["https://templates.example/unrelated-demo.jpg"] },
    websiteCandidates: [{ url: "https://business.example/real-work.jpg", source: "existing_website", alt: "real roof work" }],
    stock: { photos: [{ src: { large: "https://images.pexels.com/roof-work.jpg" }, alt: "roof installation" }] }
  });
  const official = candidates.find((candidate) => candidate.url.includes("real-work"));
  const manifest = buildImageAssetManifest(candidates, { results: [
    { id: official.id, imageType: "service_work", businessSpecific: 80, qualityScore: 85, heroScore: 88, description: "Real business work" }
  ] });
  assert.equal(manifest.hero.url, official.url);
  assert.ok(!JSON.stringify(manifest).includes("unrelated-demo"));
  assert.equal(candidates.some((candidate) => candidate.url.includes("unrelated-demo")), false);
});
