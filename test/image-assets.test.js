import assert from "node:assert/strict";
import test from "node:test";
import {
  buildImageAssetManifest,
  buildImageCandidates,
  discoverWebsiteImageCandidates,
  visionCandidates
} from "../server/image-assets.js";

test("website image discovery extracts real page assets and skips logos", async () => {
  const pages = new Map([
    ["https://example.com/", `<!doctype html><html><head><title>Acme Plumbing</title><meta property="og:image" content="/storefront.jpg"></head><body><img src="/logo.svg" alt="Acme logo"><img data-src="/team.jpg" alt="Our plumbing team"><a href="/services">Services</a></body></html>`],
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
