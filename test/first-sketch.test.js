import assert from "node:assert/strict";
import test from "node:test";
import { config } from "../server/config.js";
import {
  enforceManifestImagePlacements,
  repairFirstSketchTest,
  resolveOfficialWebsiteFromResearch,
  runFirstSketch,
  runFirstSketchQueue,
  verifyTestOpenToken
} from "../server/first-sketch.js";

process.env.LOCAL_TELEGRAM_RELAY_SECRET ||= "test-relay-secret";

test("assigned hero image is enforced after model generation without changing service images", () => {
  const authentic = "https://lh3.googleusercontent.com/authentic-business-photo=w800-h500-k-no";
  const stock = "https://images.pexels.com/photos/123/stock.jpeg?auto=compress&h=650&w=940";
  const html = `<!doctype html><html><body><section id="hero" style="background-image:url('${stock}')"><picture><source srcset="${stock} 1x, ${stock} 2x"><img src="${stock}" srcset="${stock} 2x" data-src="${stock}" alt="Business"></picture></section><section id="services"><img src="${stock}" alt="Service"></section></body></html>`;
  const result = enforceManifestImagePlacements(html, {
    hero: { url: authentic, source: "google_business" },
    services: [{ url: stock, source: "stock" }],
    stockFallbacks: []
  });
  const hero = result.match(/<section id="hero"[\s\S]*?<\/section>/i)?.[0] || "";
  const services = result.match(/<section id="services"[\s\S]*?<\/section>/i)?.[0] || "";
  assert.match(hero, new RegExp(authentic.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(hero, /pexels\.com/);
  assert.match(services, /pexels\.com/);
  assert.doesNotMatch(hero, /\bsrcset="[^"]+\s(?:1x|2x)/i);
});

test("official hero video is deterministically placed as a background with an image poster", () => {
  const heroImage = "https://example.com/hero.jpg";
  const heroVideo = "https://example.com/hero.mp4";
  const html = `<!doctype html><html><body><section id="hero"><div class="absolute inset-0"><img src="https://example.com/wrong.jpg"></div><div class="relative"><h1>Acme</h1></div></section></body></html>`;
  const result = enforceManifestImagePlacements(html, {
    hero: { url: heroImage, source: "existing_website" },
    heroVideo: { url: heroVideo, source: "existing_website" },
    services: [],
    stockFallbacks: []
  });
  const hero = result.match(/<section id="hero"[\s\S]*?<\/section>/i)?.[0] || "";
  assert.match(hero, /<video[^>]+data-sitesnap-hero-video[^>]+autoplay[^>]+muted[^>]+loop[^>]+playsinline/i);
  assert.match(hero, /poster="https:\/\/example\.com\/hero\.jpg"/i);
  assert.match(hero, /<source src="https:\/\/example\.com\/hero\.mp4" type="video\/mp4">/i);
  assert.match(hero, /<img src="https:\/\/example\.com\/hero\.jpg"/i);
});

function dependencies(overrides = {}) {
  const calls = { updates: [], rawUpdates: [], mail: [], telegram: [], deployments: [] };
  return {
    calls,
    config,
    airtable: {
      async getRecord() {
        return { id: "recABCDEFGHIJKLMN", fields: { "Business ID": "recNOPQRSTUVWXYZ1", "Business Name": "Acme Roofing" } };
      },
      async getRecordFromTable() {
        return { id: "recNOPQRSTUVWXYZ1", fields: {
          "Business Name": "Acme Roofing", Category: "Roofing", Phone: "2125550199",
          Address: "1 Main St", City: "New York", State: "NY", Email: "customer@example.com",
          "Company Facebook": "https://facebook.com/acme-roofing",
          "Booking Appointment Link": "https://calendly.com/acme-roofing"
        } };
      },
      async updateRecordInTable(tableId, id, fields) { calls.rawUpdates.push({ tableId, id, fields }); },
      async updateRecord(id, fields) { calls.updates.push({ id, fields }); }
    },
    tavily: { async search() { return { answer: "Local roofer", images: ["https://example.com/roof.jpg"], results: [] }; } },
    pexels: { async search() { return { photos: [{ src: { large: "https://images.example/roof.jpg" } }] }; } },
    sketchBrief: { async generate() { return JSON.stringify({ BUSINESS_NAME: "Acme Roofing" }); } },
    sketchHtml: { async generate() { return "<!doctype html><html><head></head><body><h1>Acme Roofing</h1><template id=\"sitesnap-category-note\">Built for roof customers.</template></body></html>"; } },
    sketchAudit: { async generate() { return "<!doctype html><html><head></head><body><h1>Acme Roofing</h1><template id=\"sitesnap-category-note\">Built for roof customers.</template></body></html>"; } },
    vercelDelivery: {
      async deployHtml(html) { calls.deployments.push(html); return { id: "dep_1", url: "preview.vercel.app" }; },
      async waitUntilReady() { return { readyState: "READY" }; }
    },
    mail: { async send(message) { calls.mail.push(message); } },
    telegram: { async send(message) { calls.telegram.push(message); } },
    ...overrides
  };
}

test("04 test mode deploys and emails only the approved inbox without Airtable writes", async () => {
  const deps = dependencies();
  const result = await runFirstSketch("recABCDEFGHIJKLMN", deps, { testMode: true });
  assert.equal(result.recipient, "levy.dave.1@gmail.com");
  assert.equal(result.auditUsed, true);
  assert.equal(result.airtableUpdated, false);
  assert.equal(deps.calls.updates.length, 0);
  assert.equal(deps.calls.telegram.length, 0);
  assert.equal(deps.calls.mail.length, 1);
  assert.equal(deps.calls.mail[0].to, "levy.dave.1@gmail.com");
  assert.match(deps.calls.mail[0].subject, /^\[SiteSnap 04 Test\]/);
  assert.match(deps.calls.deployments[0], /sitesnap-open-tracker/);
  assert.match(deps.calls.deployments[0], /data-sitesnap-anchor-nav/);
  assert.match(deps.calls.deployments[0], /data-sitesnap-test="true"/);
  const trackerMatch = deps.calls.deployments[0].match(/e=(\d+),t="([a-f0-9]+)"/);
  assert.ok(trackerMatch);
  assert.equal(verifyTestOpenToken({
    secret: process.env.LOCAL_TELEGRAM_RELAY_SECRET,
    recordId: "recABCDEFGHIJKLMN",
    businessName: "Acme Roofing",
    expiresAt: Number(trackerMatch[1]),
    token: trackerMatch[2]
  }), true);
  assert.match(deps.calls.deployments[0], /id="contact"/);
  assert.match(deps.calls.deployments[0], /google\.com\/maps/);
  assert.doesNotMatch(deps.calls.deployments[0], /<form\b/i);
  assert.match(deps.calls.deployments[0], /Why this sketch/);
  assert.match(deps.calls.deployments[0], /id="finalize-section"/);
  assert.match(deps.calls.deployments[0], /family=Inter:wght@400;600;700;800;900/);
  assert.match(deps.calls.deployments[0], /#finalize-section,#finalize-section \*\{font-family:'Inter'[^}]+!important/);
  assert.match(deps.calls.deployments[0], /sitesnap-pattern-dots/);
  assert.match(deps.calls.deployments[0], /tel:2125550199/);
  assert.doesNotMatch(deps.calls.deployments[0], /tel:\+1/);
  assert.match(deps.calls.mail[0].html, /View your website sketch/);
  assert.doesNotMatch(deps.calls.mail[0].html, /finalize\?record_id=/);
  assert.match(deps.calls.deployments[0], /checkout\?record_id=recABCDEFGHIJKLMN/);
});

test("04 no-email test mode deploys without contacting any recipient", async () => {
  const deps = dependencies({ mail: null });
  const result = await runFirstSketch("recABCDEFGHIJKLMN", deps, { testMode: true, skipEmail: true });
  assert.equal(result.success, true);
  assert.equal(result.emailSkipped, true);
  assert.equal(result.recipient, null);
  assert.equal(result.emailRedirected, false);
  assert.equal(result.airtableUpdated, false);
  assert.equal(deps.calls.updates.length, 0);
  assert.equal(deps.calls.mail.length, 0);
  assert.equal(deps.calls.deployments.length, 1);
  assert.equal(result.draftUrl, "https://preview.vercel.app");
});

test("04 queue asks Neon only for the next eligible job", async () => {
  const deps = dependencies();
  const calls = [];
  deps.airtable.nextFirstSketchQueueRecord = async (tableId, options) => {
    calls.push({ tableId, options });
    return null;
  };
  deps.airtable.listRecords = async () => { throw new Error("full-table read must not be used"); };
  const result = await runFirstSketchQueue(deps, { cutoverAt: "2026-12-01T00:00:00Z" });
  assert.deepEqual(result, { success: true, processed: 0 });
  assert.equal(calls[0].tableId, config.airtable.tableId);
  assert.deepEqual(calls[0].options.terminalStatuses, ["sent", "rejected", "disqualified", "blocked", "sending", "check_delivery"]);
});

test("04 a website request and the scheduled worker cannot send the same sketch twice", async () => {
  const deps = dependencies();
  const id = "recABCDEFGHIJKLMN";
  const lookups = [];
  let claimed = false;
  let released = false;
  deps.airtable.nextFirstSketchQueueRecord = async (_tableId, options) => {
    lookups.push(options.recordId);
    return { id, fields: { "Delivery Channel": "direct_email" } };
  };
  deps.airtable.claimFirstSketchQueueRecord = async () => {
    if (claimed) return null;
    claimed = true;
    return "lease-token";
  };
  deps.airtable.releaseFirstSketchQueueRecord = async (_tableId, recordId, token) => {
    assert.equal(recordId, id);
    assert.equal(token, "lease-token");
    released = true;
  };

  const options = { cutoverAt: "2026-12-01T00:00:00Z" };
  const results = await Promise.all([
    runFirstSketchQueue(deps, { ...options, recordId: id, trigger: "website" }),
    runFirstSketchQueue(deps, options)
  ]);
  assert.deepEqual(lookups, [id, undefined]);
  assert.deepEqual(results.map(result => result.processed).sort(), [0, 1]);
  assert.deepEqual(deps.calls.updates.slice(-2).map(update => update.fields["Sketch Delivery Status"]), ["sending", "sent"]);
  assert.equal(deps.calls.mail.length, 1);
  assert.equal(deps.calls.deployments.length, 1);
  assert.equal(released, true);
});

test("04 a timed-out email is held for delivery verification and the lease is released", async () => {
  const deps = dependencies();
  const id = "recABCDEFGHIJKLMN";
  const statuses = [];
  deps.airtable.nextFirstSketchQueueRecord = async () => ({ id, fields: {} });
  deps.airtable.claimFirstSketchQueueRecord = async () => "lease-token";
  deps.airtable.releaseFirstSketchQueueRecord = async () => { statuses.push("released"); };
  deps.airtable.updateRecord = async (_id, fields) => {
    if (fields["Sketch Delivery Status"]) statuses.push(fields["Sketch Delivery Status"]);
  };
  deps.mail.send = async () => { throw new Error("Timed out after sending"); };
  await assert.rejects(runFirstSketchQueue(deps, { cutoverAt: "2026-12-01T00:00:00Z" }), /Timed out/);
  assert.deepEqual(statuses, ["sending", "check_delivery", "released"]);
});

test("04 local-only test returns HTML without deploying, emailing or writing records", async () => {
  const deps = dependencies({ mail: null, vercelDelivery: null });
  const result = await runFirstSketch("recABCDEFGHIJKLMN", deps, {
    testMode: true,
    skipEmail: true,
    skipDeploy: true,
    includeHtml: true
  });
  assert.equal(result.success, true);
  assert.equal(result.draftUrl, null);
  assert.equal(result.deploymentId, null);
  assert.equal(result.emailSkipped, true);
  assert.equal(result.airtableUpdated, false);
  assert.match(result.html, /<!doctype html>/i);
  assert.equal(deps.calls.deployments.length, 0);
  assert.equal(deps.calls.updates.length, 0);
  assert.equal(deps.calls.mail.length, 0);
});

test("04 allows a direct website lead without a separate public profile", async () => {
  const deps = dependencies();
  deps.airtable.getRecordFromTable = async () => ({ id: "recNOPQRSTUVWXYZ1", fields: {
    "Business Name": "New Local Studio", Category: "Photography studio", Phone: "2125550199",
    Address: "1 Main St", City: "New York", State: "NY", Email: "owner@example.com", "Source System": "site"
  } });
  deps.tavily.search = async () => ({ answer: "", images: [], results: [] });
  const result = await runFirstSketch("recABCDEFGHIJKLMN", deps, { testMode: true });
  assert.equal(result.disqualified, undefined);
  assert.equal(deps.calls.deployments.length, 1);
  assert.equal(deps.calls.mail.length, 1);
});

test("04 promotes a Tavily result to the official website only when it matches the business", () => {
  const facts = {
    businessName: "Medical Plan Choices",
    city: "Largo",
    state: "FL",
    phone: "813-314-7575",
    website: ""
  };
  const research = {
    results: [
      {
        title: "Medical Plan Choices | SiteSnap Preview",
        url: "https://corp-preview-example-snapsite-preview.vercel.app/",
        content: "Medical Plan Choices in Largo, FL. Call 813-314-7575."
      },
      {
        title: "Medical Plan Choices Website Preview",
        url: "https://trysitesnap.com/finalize?business=Medical%20Plan%20Choices",
        content: "Medical Plan Choices in Largo, FL. Call 813-314-7575."
      },
      {
        title: "Enroll with Medical Plan Choices",
        url: "https://www.sunfirematrix.com/app/consumer/ember/?sfagid=16560096",
        content: "Medical Plan Choices in Largo, FL. Call 813-314-7575 to enroll."
      },
      {
        title: "Medical Plan Choices Insurance Agency | BBB",
        url: "https://www.bbb.org/us/fl/largo/profile/example",
        content: "Medical Plan Choices, Largo FL, 813-314-7575"
      },
      {
        title: "Medical Plan Choices",
        url: "https://medicareplanchoices.org/contact?source=search",
        content: "Medical Plan Choices in Largo, FL. Call 813-314-7575."
      }
    ]
  };
  assert.equal(resolveOfficialWebsiteFromResearch(facts, research), "https://medicareplanchoices.org/");
  assert.equal(resolveOfficialWebsiteFromResearch(facts, {
    results: [
      {
        title: "Medical plan choices | Adobe OE Experience",
        url: "https://benefitsenrollment.adobe.com/medical-plan-choices"
      },
      {
        title: "Medical Plan Choices",
        url: "https://medicareplanchoices.org"
      }
    ]
  }), "https://medicareplanchoices.org/");
  assert.equal(resolveOfficialWebsiteFromResearch({ ...facts, website: "trysitesnap.com" }, research), "https://medicareplanchoices.org/");
  assert.equal(resolveOfficialWebsiteFromResearch(facts, {
    results: [{ title: "Another Agency", url: "https://unrelated.example", content: "Miami insurance" }]
  }), "");
});

test("04 mines resolved official-site copy for the brief and excludes unrelated Tavily images", async () => {
  let briefInput = "";
  let tavilyCalls = 0;
  const deps = dependencies({
    websiteDiscovery: async () => ({
      images: [{
        url: "https://medicareplanchoices.org/images/agent.jpg",
        source: "existing_website",
        alt: "Medical Plan Choices agent"
      }],
      pages: [{
        title: "Medical Plan Choices",
        url: "https://medicareplanchoices.org/",
        headings: [
          "When it comes to Medicare or The Affordable Care Act, YOU HAVE CHOICES.",
          "CLICK HERE &nbsp; for Medicare - OR- CLICK HERE for The Affordable Care Act",
          "Medicare Advantage Plans",
          "Medicare Supplement Plans",
          "Affordable Care Act Plans",
          "Medicare Part D Plans"
        ],
        content: "Medical Plan Choices offers Medicare Advantage Plans, Medicare Supplement Plans, Affordable Care Act Plans, and Medicare Part D Plans in Florida."
      }]
    })
  });
  deps.airtable.getRecordFromTable = async () => ({ id: "recNOPQRSTUVWXYZ1", fields: {
    "Business Name": "Medical Plan Choices", Category: "Insurance Agency", Phone: "813-314-7575",
    Address: "801 W Bay Dr #423", City: "Largo", State: "FL", Email: "lauren@example.com",
    Website: "https://trysitesnap.com/finalize?record_id=old-preview"
  } });
  deps.tavily.search = async () => {
    tavilyCalls += 1;
    if (tavilyCalls === 1) return {
      answer: "",
      images: ["https://www.sunfireinc.com/unrelated-community-event.webp"],
      results: [{ title: "Medical Plan Choices Preview", url: "https://trysitesnap.com/preview", content: "Medical Plan Choices in Largo, FL." }]
    };
    return {
      answer: "Medical Plan Choices in Largo",
      images: [],
      results: [{
        title: "Medical Plan Choices",
        url: "https://medicareplanchoices.org/contact",
        content: "Medical Plan Choices in Largo, FL. Call 813-314-7575."
      }]
    };
  };
  deps.sketchBrief.generate = async ({ user }) => {
    briefInput = user;
    return JSON.stringify({
      BUSINESS_NAME: "Medical Plan Choices",
      SERVICES: ["insurance_agency"]
    });
  };
  const result = await runFirstSketch("recABCDEFGHIJKLMN", deps, { testMode: true, skipEmail: true });
  assert.equal(result.resolvedWebsite, "https://medicareplanchoices.org/");
  assert.equal(tavilyCalls, 2);
  assert.notEqual(result.runtimeRevision, undefined);
  assert.equal(result.websiteDiagnostics.suppliedRejectedAsSiteSnap, true);
  assert.equal(result.websiteDiagnostics.researchedRejectedAsSiteSnap, false);
  assert.match(briefInput, /Medicare Supplement Plans/);
  assert.match(briefInput, /official_website_crawl/);
  assert.deepEqual(result.brief.SERVICES, [
    "Medicare Advantage Plans", "Medicare Supplement Plans", "Affordable Care Act Plans", "Medicare Part D Plans"
  ]);
  assert.ok(!JSON.stringify(result.imageAssets).includes("sunfireinc.com"));
});

test("04 disqualifies a sourced lead with no usable business profile before AI, deploy or email", async () => {
  const deps = dependencies();
  deps.airtable.getRecordFromTable = async () => ({ id: "recNOPQRSTUVWXYZ1", fields: {
    "Business Name": "Bare Listing", Category: "Auto detailing service", Phone: "2125550199",
    Address: "1 Main St", City: "New York", State: "NY", Email: "owner@example.com", "Source System": "overture"
  } });
  deps.tavily.search = async () => ({ answer: "", images: [], results: [] });
  let briefCalls = 0;
  deps.sketchBrief.generate = async () => { briefCalls += 1; return "{}"; };
  const result = await runFirstSketch("recABCDEFGHIJKLMN", deps);
  assert.equal(result.disqualified, true);
  assert.equal(result.reason, "INSUFFICIENT_BUSINESS_PROFILE");
  assert.equal(result.emailSkipped, true);
  assert.equal(briefCalls, 0);
  assert.equal(deps.calls.deployments.length, 0);
  assert.equal(deps.calls.mail.length, 0);
  assert.equal(deps.calls.rawUpdates[0].fields["Lead Decision"], "rejected");
  assert.equal(deps.calls.rawUpdates[0].fields["Lead Rejection Reason"], "INSUFFICIENT_BUSINESS_PROFILE");
  assert.equal(deps.calls.updates[0].fields["Sketch Delivery Status"], "rejected");
});

test("04 stock search is industry-specific and does not use the city as visual subject", async () => {
  const deps = dependencies({ mail: null, vercelDelivery: null });
  deps.airtable.getRecordFromTable = async () => ({ id: "recNOPQRSTUVWXYZ1", fields: {
    "Business Name": "Smooth Clinic", Category: "Medical Spa", City: "St Petersburg", State: "FL"
  } });
  let query = "";
  deps.pexels.search = async (value) => { query = value; return { photos: [] }; };
  await runFirstSketch("recABCDEFGHIJKLMN", deps, { testMode: true, skipEmail: true, skipDeploy: true });
  assert.match(query, /medical spa laser treatment clinic/i);
  assert.doesNotMatch(query, /st petersburg|florida|\bfl\b/i);
});

test("04 never publishes the internal test recipient as business contact data", async () => {
  const deps = dependencies();
  deps.airtable.getRecordFromTable = async () => ({ id: "recNOPQRSTUVWXYZ1", fields: {
    "Business Name": "Acme Roofing", Category: "Roofing", Phone: "+1 (212) 555-0199",
    Address: "1 Main St", City: "New York", State: "NY", Email: "levy.dave.1@gmail.com", "Source System": "site"
  } });
  deps.sketchHtml.generate = async () => '<!doctype html><html><head></head><body><img alt="Acme logo" class="w-9 h-9 rounded-full object-cover"><a href="mailto:levy.dave.1@gmail.com">levy.dave.1@gmail.com</a><template id="sitesnap-category-note">Built for roof customers.</template></body></html>';
  deps.sketchAudit.generate = deps.sketchHtml.generate;
  await runFirstSketch("recABCDEFGHIJKLMN", deps, { testMode: true });
  assert.doesNotMatch(deps.calls.deployments[0], /levy\.dave\.1@gmail\.com/);
  assert.doesNotMatch(deps.calls.deployments[0], /rounded-full object-cover/);
  assert.match(deps.calls.deployments[0], /sitesnap-brand-logo object-contain/);
  assert.match(deps.calls.deployments[0], /onerror="this\.remove\(\)"/);
});

test("04 replaces fake generated forms with a real map and separates the logo header", async () => {
  const deps = dependencies();
  const generated = '<!doctype html><html><head></head><body><header class="bg-dark"><img alt="Acme logo"></header><section id="contact"><div><h3>Request a Free Quote</h3><form onsubmit="alert(1)"><input required><button type="submit">Send</button></form></div></section></body></html>';
  deps.sketchHtml.generate = async () => generated;
  deps.sketchAudit.generate = async () => generated;
  await runFirstSketch("recABCDEFGHIJKLMN", deps, { testMode: true });
  const html = deps.calls.deployments[0];
  assert.doesNotMatch(html, /<form\b/i);
  assert.doesNotMatch(html, /onsubmit=/i);
  assert.match(html, /class="bg-dark sitesnap-brand-header"/);
  assert.match(html, /data-sitesnap-map/);
  assert.match(html, /Map for Acme Roofing/);
  assert.match(html, />Find Us<\/h3>/);
  assert.doesNotMatch(html, /Request a Free Quote/);
  assert.match(html, /footer:not\(\[data-sitesnap-footer\]\).*color:#f8fafc!important/);
});

test("04 repair mode safely republishes an existing preview without Airtable writes", async () => {
  const deps = dependencies({
    async fetchHtml() {
      return '<!doctype html><html><head></head><body><header><img alt="Acme logo"></header><section id="contact"><h3>Request a Free Quote</h3><div data-sitesnap-map><iframe src="https://www.google.com/maps?q=Acme&output=embed"></iframe></div></section><style data-sitesnap-preview>.old{}</style><script data-sitesnap-open-tracker>old()</script></body></html>';
    }
  });
  const result = await repairFirstSketchTest(deps, {
    recordId: "recABCDEFGHIJKLMN",
    sourceUrl: "https://old-preview.vercel.app"
  });
  assert.equal(result.repaired, true);
  assert.equal(result.airtableUpdated, false);
  assert.equal(deps.calls.updates.length, 0);
  assert.equal(deps.calls.mail[0].to, "levy.dave.1@gmail.com");
  assert.match(deps.calls.mail[0].subject, /^\[SiteSnap 04 Test — Corrected\]/);
  assert.doesNotMatch(deps.calls.deployments[0], /<form\b/i);
  assert.doesNotMatch(deps.calls.deployments[0], /old\(\)/);
  assert.match(deps.calls.deployments[0], /data-sitesnap-map/);
  assert.match(deps.calls.deployments[0], />Find Us<\/h3>/);
  assert.match(deps.calls.deployments[0], /sitesnap-brand-header/);
});

test("04 repairs a truncated model document once", async () => {
  const deps = dependencies();
  let auditCalls = 0;
  deps.sketchHtml.generate = async () => '<!doctype html><html><head></head><body><main>truncated';
  deps.sketchAudit.generate = async () => {
    auditCalls += 1;
    return '<!doctype html><html><head></head><body><h1>Repaired</h1></body></html>';
  };
  await runFirstSketch("recABCDEFGHIJKLMN", deps, { testMode: true });
  assert.equal(auditCalls, 1);
  assert.match(deps.calls.deployments[0], /<h1>Repaired<\/h1>/);
  assert.match(deps.calls.deployments[0], /data-sitesnap-preview/);
});

test("04 safely completes an audited document that only omitted final closing tags", async () => {
  const deps = dependencies();
  deps.sketchHtml.generate = async () => '<!doctype html><html><head></head><body><header></header><main><section id="hero"></section><section id="services"></section><section id="process"></section><section id="reviews"></section><section id="contact"></section></main><footer></footer></body></html>';
  deps.sketchAudit.generate = async () => '<!doctype html><html><head></head><body><header></header><main><section id="hero"><h1>Audited design</h1></section><section id="services"></section><section id="process"></section><section id="reviews"></section><section id="contact"></section></main><footer></footer>';
  const result = await runFirstSketch("recABCDEFGHIJKLMN", deps, { testMode: true });
  assert.equal(result.fallbackUsed, false);
  assert.equal(result.auditClosingTagsRecovered, true);
  assert.equal(result.auditStructureError, "missing closing body tag");
  assert.match(deps.calls.deployments[0], /Audited design/);
  assert.match(deps.calls.deployments[0], /<\/body>\s*<\/html>/i);
});

test("04 audits only the body for long documents and merges it back into the original head", async () => {
  const deps = dependencies();
  const padding = ".card{" + "color:#123;".repeat(2200) + "}";
  const unusedImage = "https://images.example/unused.jpg";
  deps.pexels.search = async () => ({ photos: [{ src: { large: "https://images.example/roof.jpg" } }, { src: { large: unusedImage } }] });
  deps.sketchHtml.generate = async () => `<!doctype html><html><head><style>${padding}</style></head><body>\n  <!-- internal audit marker -->\n  <header></header>\n  <main><section id="hero"><img src="https://images.example/roof.jpg"></section><section id="services"><article>Service</article></section><section id="process"></section><section id="reviews"></section><section id="contact"></section></main>\n  <footer></footer>\n</body></html>`;
  let auditPrompt = "";
  let auditSystemPrompt = "";
  deps.sketchAudit.generate = async ({ user, system }) => {
    auditPrompt = user;
    auditSystemPrompt = system;
    return '<body><header></header><main><section id="hero"><h1>Body audited</h1></section><section id="services"><article>Service</article></section><section id="process"></section><section id="reviews"></section><section id="contact"></section></main><footer></footer></body>';
  };
  await runFirstSketch("recABCDEFGHIJKLMN", deps, { testMode: true });
  assert.match(auditPrompt, /^CLAUDE_BODY:/);
  assert.doesNotMatch(auditPrompt, /\.card\{/);
  assert.doesNotMatch(auditPrompt, /internal audit marker/);
  assert.match(auditPrompt, /IMAGE_ASSET_MANIFEST:/);
  assert.match(auditPrompt, /unused\.jpg/);
  assert.match(auditPrompt, /images\.example\/roof\.jpg/);
  assert.doesNotMatch(auditPrompt, />\s+</);
  assert.match(auditSystemPrompt, /SERVICES LAYOUT REPAIR IS REQUIRED ON DESKTOP AND MOBILE/);
  assert.match(auditSystemPrompt, /full-width block above every service-card grid/i);
  assert.match(auditSystemPrompt, /CONTACT MAP REPAIR IS REQUIRED/);
  assert.match(auditSystemPrompt, /#contact must contain exactly one real Google Maps iframe/i);
  assert.match(deps.calls.deployments[0], /<style>\.card\{/);
  assert.match(deps.calls.deployments[0], /Body audited/);
});

test("04 fails closed instead of deploying an unaudited Claude document", async () => {
  const deps = dependencies();
  deps.sketchHtml.generate = async () => '<!doctype html><html><head></head><body><header></header><main><section id="hero"></section><section id="services"></section><section id="process"></section><section id="reviews"></section><section id="contact"></section></main><footer></footer>';
  deps.sketchAudit.generate = async () => { throw new Error("audit unavailable"); };
  await assert.rejects(
    runFirstSketch("recABCDEFGHIJKLMN", deps, { testMode: true }),
    (error) => error.code === "SCENARIO_04_AUDIT_FAILED"
      && error.stage === "html_audit"
      && Number.isFinite(error.timings?.html_audit)
  );
  assert.equal(deps.calls.deployments.length, 0);
});

test("04 deploys a complete deterministic fallback when the repair remains truncated", async () => {
  const deps = dependencies();
  deps.sketchHtml.generate = async () => "<html><body><main>truncated";
  deps.sketchAudit.generate = async () => "<html><body><main>still truncated";
  const result = await runFirstSketch("recABCDEFGHIJKLMN", deps, { testMode: true });
  assert.equal(result.auditUsed, true);
  assert.equal(result.fallbackUsed, true);
  assert.equal(result.sourceStructureError, "missing closing body tag");
  assert.equal(result.auditStructureError, "missing closing body tag");
  assert.ok(result.sourceHtmlLength > 0);
  assert.ok(result.auditHtmlLength > 0);
  assert.match(deps.calls.deployments[0], /<!doctype html>/i);
  assert.match(deps.calls.deployments[0], /google\.com\/maps/);
  assert.match(deps.calls.deployments[0], /https:\/\/(?:images\.)?example\.com\/roof\.jpg/);
  assert.doesNotMatch(deps.calls.deployments[0], /<form\b/i);
  assert.match(deps.calls.deployments[0], /data-sitesnap-service-card/);
  assert.doesNotMatch(deps.calls.deployments[0], /Helpful Local Team|Customer-Focused Service/);
  assert.match(deps.calls.deployments[0], /class="service-head"/);
  assert.match(deps.calls.deployments[0], /grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/);
  assert.match(deps.calls.deployments[0], /class="step-head"/);
  assert.match(deps.calls.deployments[0], /aspect-ratio:4\/3/);
});

test("04 preserves the Make service/mobile rules and gives both generation stages enough output budget", async () => {
  const prompts = {};
  const deps = dependencies();
  deps.sketchBrief.generate = async (prompt) => {
    prompts.brief = prompt;
    return JSON.stringify({ BUSINESS_NAME: "Acme Roofing" });
  };
  deps.sketchHtml.generate = async (prompt) => {
    prompts.html = prompt;
    return '<!doctype html><html><head></head><body><section id="services"></section></body></html>';
  };
  deps.sketchAudit.generate = async (prompt) => {
    prompts.audit = prompt;
    return '<!doctype html><html><head></head><body><section id="services"></section></body></html>';
  };
  await runFirstSketch("recABCDEFGHIJKLMN", deps, { testMode: true });
  assert.equal(prompts.html.maxTokens, 16000);
  assert.equal(prompts.audit.maxTokens, 24000);
  assert.match(prompts.html.system, /icon \+ title on the same horizontal row/i);
  assert.match(prompts.html.system, /two columns \(grid-cols-2\)/i);
  assert.match(prompts.html.system, /visible foreground photo card/i);
  assert.match(prompts.html.system, /exactly-three-step Process/i);
  assert.match(prompts.html.system, /full-width block above every service-card grid/i);
  assert.match(prompts.html.system, /Never place the Services intro beside cards/i);
  assert.match(prompts.html.system, /real Google Maps iframe inside Contact/i);
  assert.match(prompts.html.system, /map must be inside #contact/i);
  assert.match(prompts.html.system, /first two non-stock services assets/i);
  assert.match(prompts.html.system, /stars must never stack vertically/i);
  assert.match(prompts.html.system, new RegExp(`copyright year only as ${new Date().getUTCFullYear()}`, "i"));
  assert.match(prompts.html.system, /data-sitesnap-services-intro/);
  assert.match(prompts.html.system, /data-sitesnap-services-cards/);
  assert.match(prompts.html.system, /data-sitesnap-service-card/);
  assert.match(prompts.html.system, /never (?:render )?5/i);
  assert.match(prompts.html.system, /only one suitable photo is available, use a full-width featured card/i);
  assert.match(prompts.audit.system, /SERVICES DESKTOP AND MOBILE QA IS MANDATORY/);
  assert.match(prompts.audit.system, /full-width two-column grid, with any unpaired last card filling its row/i);
  assert.match(prompts.audit.system, /only one suitable photo, use one full-width featured card/i);
  assert.match(prompts.audit.system, /Remove any separate Location\/Map section/i);
  assert.match(prompts.audit.system, /only map is inside #contact/i);
  assert.match(prompts.audit.system, /accessible left\/right mobile controls/i);
  assert.match(prompts.audit.system, /closed factual whitelist/i);
  assert.match(prompts.audit.system, /category_only.*exactly one main service card/i);
  assert.match(prompts.audit.system, /remove all stock from Services/i);
  assert.match(prompts.audit.system, /inline-flex flex-row flex-nowrap/i);
  assert.match(prompts.audit.system, new RegExp(`must be ${new Date().getUTCFullYear()}`, "i"));
  assert.match(prompts.brief.system, /BOLD_INDUSTRIAL/);
  assert.match(prompts.brief.system, /editorial_hero/);
  assert.match(prompts.brief.system, /rounded_corner_photos/);
  assert.match(prompts.html.user, /https:\/\/facebook\.com\/acme-roofing/);
  assert.match(prompts.html.user, /https:\/\/calendly\.com\/acme-roofing/);
});

test("04 repairs a stale footer year with the simple audit model before deployment", async () => {
  const deps = dependencies();
  const currentYear = new Date().getUTCFullYear();
  const staleYear = currentYear - 1;
  const page = (year) => `<!doctype html><html><head></head><body><header></header><main><section id="hero"></section><section id="services"></section><section id="process"></section><section id="reviews"></section><section id="contact"></section></main><footer>© ${year} Acme Roofing</footer></body></html>`;
  deps.sketchHtml.generate = async () => page(staleYear);
  let auditCalls = 0;
  deps.sketchAudit.generate = async () => {
    auditCalls += 1;
    return page(auditCalls === 1 ? staleYear : currentYear);
  };
  const result = await runFirstSketch("recABCDEFGHIJKLMN", deps, { testMode: true });
  assert.equal(result.qualityRepairUsed, true);
  assert.equal(auditCalls, 2);
  assert.match(deps.calls.deployments[0], new RegExp(`© ${currentYear}`));
  assert.doesNotMatch(deps.calls.deployments[0], new RegExp(`© ${staleYear}`));
});

test("04 repairs a five-card side-by-side Services layout before deployment", async () => {
  const deps = dependencies();
  const verifiedServices = ["Roof Installation", "Roof Repair", "Gutter Installation", "Gutter Repair", "Roof Inspection", "Storm Damage Repair"];
  deps.airtable.getRecordFromTable = async () => ({ id: "recNOPQRSTUVWXYZ1", fields: {
    "Business Name": "Acme Roofing", Category: "Roofing", Phone: "2125550199",
    Address: "1 Main St", City: "New York", State: "NY", Email: "customer@example.com",
    Services: verifiedServices, "Company Facebook": "https://facebook.com/acme-roofing"
  } });
  deps.sketchBrief.generate = async () => JSON.stringify({ BUSINESS_NAME: "Acme Roofing", SERVICES: verifiedServices });
  const serviceArticles = (count, marked = false) => verifiedServices.slice(0, count).map((name) => `<article${marked ? " data-sitesnap-service-card" : ""}><h3>${name}</h3></article>`).join("");
  const page = ({ count, valid }) => `<!doctype html><html><head></head><body><header></header><main><section id="hero"></section><section id="services"><div${valid ? " data-sitesnap-services-intro class=\"w-full col-span-full\"" : ""}><h2>Services</h2></div><div${valid ? " data-sitesnap-services-cards class=\"w-full col-span-full\"" : ""}>${serviceArticles(count, valid)}</div></section><section id="process"></section><section id="reviews"></section><section id="contact"></section></main><footer></footer></body></html>`;
  const invalid = page({ count: 5, valid: false });
  const repaired = page({ count: 6, valid: true });
  deps.sketchHtml.generate = async () => invalid;
  let auditCalls = 0;
  deps.sketchAudit.generate = async () => {
    auditCalls += 1;
    return auditCalls === 1 ? invalid : repaired;
  };
  const result = await runFirstSketch("recABCDEFGHIJKLMN", deps, { testMode: true });
  assert.equal(result.qualityRepairUsed, true);
  assert.equal(auditCalls, 2);
  const servicesHtml = deps.calls.deployments[0].match(/<section id="services">[\s\S]*?<\/section>/i)?.[0] || "";
  assert.equal((servicesHtml.match(/data-sitesnap-service-card/g) || []).length, 6);
  assert.match(deps.calls.deployments[0], /data-sitesnap-services-intro class="w-full col-span-full"/);
  assert.match(deps.calls.deployments[0], /data-sitesnap-services-cards class="w-full col-span-full"/);
});

test("04 removes plausible but unverified sub-services from a category-only lead", async () => {
  const deps = dependencies();
  deps.airtable.getRecordFromTable = async () => ({ id: "recNOPQRSTUVWXYZ1", fields: {
    "Business Name": "Direct Detailer", Category: "Auto detailing service", Phone: "2125550199",
    Address: "1 Main St", City: "New York", State: "NY", Email: "owner@example.com", "Source System": "site"
  } });
  deps.sketchBrief.generate = async () => JSON.stringify({
    BUSINESS_NAME: "Direct Detailer",
    SERVICES: ["Interior Detailing", "Paint Correction", "Hand Wash & Wax", "Odor Elimination"]
  });
  const page = (services) => `<!doctype html><html><head></head><body><header></header><main><section id="hero"></section><section id="services"><div data-sitesnap-services-intro class="w-full col-span-full"><h2>Services</h2></div><div data-sitesnap-services-cards class="w-full col-span-full">${services.map((name) => `<article data-sitesnap-service-card><h3>${name}</h3></article>`).join("")}</div></section><section id="process"></section><section id="reviews"></section><section id="contact"></section></main><footer></footer></body></html>`;
  const invented = page(["Interior Detailing", "Paint Correction", "Hand Wash & Wax", "Odor Elimination"]);
  const grounded = page(["Auto detailing service"]);
  deps.sketchHtml.generate = async () => invented;
  let auditCalls = 0;
  let repairPrompt = "";
  deps.sketchAudit.generate = async (prompt) => {
    auditCalls += 1;
    if (auditCalls === 2) repairPrompt = prompt.user;
    return auditCalls === 1 ? invented : grounded;
  };
  const result = await runFirstSketch("recABCDEFGHIJKLMN", deps, { testMode: true });
  assert.equal(result.qualityRepairUsed, true);
  assert.match(repairPrompt, /VERIFIED_SERVICES_CLOSED_LIST:\n\["Auto detailing service"\]/);
  const html = deps.calls.deployments[0];
  const servicesHtml = html.match(/<section id="services">[\s\S]*?<\/section>/i)?.[0] || "";
  assert.equal((servicesHtml.match(/data-sitesnap-service-card/g) || []).length, 1);
  assert.match(html, /Auto detailing service/);
  assert.doesNotMatch(html, /Paint Correction|Odor Elimination/);
});

test("04 fails closed when stock remains in Services despite two authentic service assets", async () => {
  const deps = dependencies();
  deps.airtable.getRecordFromTable = async () => ({ id: "recNOPQRSTUVWXYZ1", fields: {
    "Business Name": "Acme Roofing", Category: "Roofing", Phone: "2125550199",
    Address: "1 Main St", City: "New York", State: "NY", Email: "customer@example.com",
    "Main Photo URL": "https://images.example/main.jpg", "Source System": "site"
  } });
  deps.tavily.search = async () => ({
    answer: "Official Acme Roofing images",
    images: [
      "https://images.example/about.jpg",
      "https://images.example/service-a.jpg",
      "https://images.example/service-b.jpg"
    ],
    results: []
  });
  deps.pexels.search = async () => ({ photos: [{ src: { large: "https://images.example/stock.jpg" } }] });
  const badPage = '<!doctype html><html><head></head><body><header></header><main><section id="hero"></section><section id="services"><img src="https://images.example/stock.jpg"></section><section id="process"></section><section id="reviews"></section><section id="contact"></section></main><footer></footer></body></html>';
  deps.sketchHtml.generate = async () => badPage;
  deps.sketchAudit.generate = async () => badPage;
  await assert.rejects(
    runFirstSketch("recABCDEFGHIJKLMN", deps, { testMode: true }),
    (error) => error.code === "SCENARIO_04_QUALITY_FAILED"
      && error.stage === "html_quality"
      && /authentic business photos/i.test(error.upstreamDetails)
      && Number.isFinite(error.timings?.html_quality_repair)
  );
  assert.equal(deps.calls.deployments.length, 0);
});

test("04 deterministically replaces icon placeholders and repairs mobile overflow classes", async () => {
  const deps = dependencies();
  const generated = '<!doctype html><html><head></head><body><header><strong>Licensed &amp; Insured</strong></header><section id="services"><div class="overflow-x-auto"><article class="min-w-85vw col-span-2 md:col-span-1"><div class="flex"><span>[ICON_STORM]</span><h3 class="font-700">Storm Repair</h3></div><p>Request a Free Assessment — at no cost.</p></article></div></section></body></html>';
  deps.sketchHtml.generate = async () => generated;
  deps.sketchAudit.generate = async () => generated;
  await runFirstSketch("recABCDEFGHIJKLMN", deps, { testMode: true });
  const html = deps.calls.deployments[0];
  assert.doesNotMatch(html, /\[ICON_STORM\]/);
  assert.match(html, /data-lucide="cloud-lightning"/);
  assert.match(html, /lucide@latest/);
  assert.match(html, /lucide\.createIcons\(\)/);
  assert.match(html, /min-w-\[85vw\]/);
  assert.doesNotMatch(html, /\bcol-span-2\s+md:col-span-1\b/);
  assert.doesNotMatch(html, /\bfont-700\b/);
  assert.doesNotMatch(html, /Licensed &amp; Insured/i);
  assert.doesNotMatch(html, /Free Assessment|at no cost/i);
  assert.match(html, /Professional Service/);
  assert.match(html, /html,body\{max-width:100%;overflow-x:hidden\}/);
  assert.match(html, /sitesnap-brand-header>div>:first-child/);
  assert.match(html, /sitesnap-compact-grid/);
  assert.match(html, /sitesnap-service-head/);
  assert.match(html, /grid-template-columns:repeat\(2,minmax\(0,1fr\)\)!important/);
  assert.match(html, /querySelectorAll\("article,div,li"\)/);
  assert.match(html, /data-sitesnap-extra-service/);
  assert.match(html, /data-sitesnap-extra-service="hidden"\]\{display:none!important\}/);
  assert.match(html, /sitesnapImageRepair/);
  assert.match(html, /naturalWidth>=240/);
  assert.match(html, /heroMotion="mosaic"/);
  assert.match(html, /sitesnap-hero-mosaic-layer/);
  assert.match(html, /naturalWidth>=900&&img\.naturalHeight>=500&&img\.naturalWidth\*img\.naturalHeight>=450000/);
  assert.match(html, /sitesnapHeroFallback/);
  assert.match(html, /gridTemplateColumns="minmax\(0,1fr\)"/);
  assert.match(html, /sitesnap-hero-tile-in/);
});

test("04 assigns the alternate subtle drift Hero motion deterministically", async () => {
  const deps = dependencies();
  await runFirstSketch("recABCDEFGHIJKLMO", deps, { testMode: true });
  assert.match(deps.calls.deployments[0], /heroMotion="drift"/);
  assert.match(deps.calls.deployments[0], /sitesnap-hero-drift/);
});

test("04 still deploys when every optional research and AI provider fails", async () => {
  const deps = dependencies();
  deps.tavily.search = async () => { throw new Error("tavily unavailable"); };
  deps.pexels.search = async () => { throw new Error("pexels unavailable"); };
  deps.sketchBrief.generate = async () => { throw new Error("brief unavailable"); };
  deps.sketchHtml.generate = async () => { throw new Error("html unavailable"); };
  deps.sketchAudit.generate = async () => { throw new Error("repair should not run"); };
  const result = await runFirstSketch("recABCDEFGHIJKLMN", deps, { testMode: true });
  assert.equal(result.researchFallbackUsed, true);
  assert.equal(result.briefFallbackUsed, true);
  assert.equal(result.htmlProviderFailed, true);
  assert.deepEqual(result.htmlProviderError, {
    code: "SCENARIO_04_HTML_FAILED",
    upstreamStatus: null,
    details: "html unavailable"
  });
  assert.equal(result.fallbackUsed, true);
  assert.equal(result.repairProviderFailed, false);
  assert.match(deps.calls.deployments[0], /Professional Roofing services/i);
});

test("04 live mode mirrors the Make fields and notifies after deployment", async () => {
  const deps = dependencies();
  const result = await runFirstSketch("recABCDEFGHIJKLMN", deps);
  assert.equal(result.airtableUpdated, true);
  assert.equal(deps.calls.updates.length, 2);
  const update = deps.calls.updates[0].fields;
  assert.equal(update[config.firstSketch.fields.customerEmail], "customer@example.com");
  assert.equal(update[config.firstSketch.fields.auditedOutput], update[config.firstSketch.fields.claudeOutput]);
  assert.equal(update[config.firstSketch.fields.draftSiteUrl], "preview.vercel.app");
  assert.match(update[config.firstSketch.fields.htmlTake1], /"index.html"/);
  assert.equal(deps.calls.mail[0].to, "customer@example.com");
  assert.equal(deps.calls.telegram.length, 0);
  assert.equal(deps.calls.updates[1].fields["Sketch Delivery Status"], "sent");
  assert.match(deps.calls.deployments[0], /sitesnap-open-tracker/);
});

test("04 live retry returns an existing draft without regenerating or emailing", async () => {
  const deps = dependencies();
  deps.airtable.getRecord = async () => ({ id: "recABCDEFGHIJKLMN", fields: {
    "Business ID": "recNOPQRSTUVWXYZ1",
    "Business Name": "Acme Roofing",
    "Customer Email": "customer@example.com",
    "Draft Site URL": "existing-preview.vercel.app"
  } });
  const result = await runFirstSketch("recABCDEFGHIJKLMN", deps);
  assert.equal(result.duplicate, true);
  assert.equal(result.draftUrl, "https://existing-preview.vercel.app");
  assert.equal(deps.calls.deployments.length, 0);
  assert.equal(deps.calls.updates.length, 0);
  assert.equal(deps.calls.mail.length, 0);
});

test("04 recovers only the failed email stage for an existing live draft", async () => {
  const deps = dependencies();
  deps.airtable.getRecord = async () => ({ id: "recABCDEFGHIJKLMN", fields: {
    "Business ID": "recNOPQRSTUVWXYZ1",
    "Business Name": "Acme Roofing",
    "Customer Email": "customer@example.com",
    "Draft Site URL": "existing-preview.vercel.app"
  } });
  const result = await runFirstSketch("recABCDEFGHIJKLMN", deps, { retryEmail: true });
  assert.equal(result.recoveredEmail, true);
  assert.equal(result.draftUrl, "https://existing-preview.vercel.app");
  assert.equal(deps.calls.deployments.length, 0);
  assert.equal(deps.calls.updates.length, 1);
  assert.equal(deps.calls.updates[0].fields["Sketch Delivery Status"], "sent");
  assert.equal(deps.calls.updates[0].fields["Generation Status"], "Sketch Sent");
  assert.equal(deps.calls.mail.length, 1);
  assert.equal(deps.calls.mail[0].to, "customer@example.com");
});
