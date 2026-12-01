import test from "node:test";
import assert from "node:assert/strict";
import { createClaudeSiteAuditClient, createClaudeVisionClient } from "../server/clients.js";

function response(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" }
  });
}

test("Claude vision isolates an inaccessible image instead of losing the whole analysis", async () => {
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    const urls = body.messages[0].content
      .filter((part) => part.type === "image")
      .map((part) => part.source.url);
    if (urls.length > 1 && urls.includes("https://images.example/bad.jpg")) {
      return response(400, { error: { message: "Could not download image" } });
    }
    if (urls.includes("https://images.example/bad.jpg")) {
      return response(400, { error: { message: "Could not download image" } });
    }
    const results = urls.map((url) => ({
      id: url.includes("hero") ? "image_01" : "image_03",
      imageType: url.includes("hero") ? "storefront" : "service_work",
      qualityScore: 90
    }));
    return response(200, { content: [{ type: "text", text: JSON.stringify({ results }) }] });
  };
  const client = createClaudeVisionClient({
    apiKey: "test",
    model: "claude-test",
    timeoutMs: 1000,
    attempts: 1,
    fetchImpl
  });

  const result = await client.analyze({
    businessName: "Example",
    category: "Contractor",
    website: "https://example.com",
    candidates: [
      { id: "image_01", url: "https://images.example/hero.jpg", source: "existing_website" },
      { id: "image_02", url: "https://images.example/bad.jpg", source: "web_research" },
      { id: "image_03", url: "https://images.example/work.jpg", source: "existing_website" }
    ]
  });

  assert.deepEqual(result.results.map((item) => item.id).sort(), ["image_01", "image_03"]);
  assert.deepEqual(result.failedIds, ["image_02"]);
});

test("Claude vision still reports a full provider failure when no image can be analyzed", async () => {
  const client = createClaudeVisionClient({
    apiKey: "test",
    model: "claude-test",
    timeoutMs: 1000,
    attempts: 1,
    fetchImpl: async () => response(400, { error: { message: "Could not download image" } })
  });

  await assert.rejects(() => client.analyze({
    candidates: [{ id: "image_01", url: "https://images.example/bad.jpg", source: "existing_website" }]
  }), /failed for every candidate/i);
});

test("Claude site audit uses Haiku-compatible structured output and returns usage", async () => {
  let request;
  const client = createClaudeSiteAuditClient({
    apiKey: "test", model: "claude-haiku-5-5", timeoutMs: 1000,
    fetchImpl: async (_url, options) => {
      request = JSON.parse(options.body);
      return response(200, { model: "claude-haiku-5-5", usage: { input_tokens: 100, output_tokens: 20 }, content: [{ type: "text", text: JSON.stringify({ classification: "average", visualScore: 61, confidence: 90, criticalIssue: false, summary: "Dated but usable" }) }] });
    }
  });
  const result = await client.analyze({ businessName: "Example", website: "https://example.com", desktopScreenshot: "abc", mobileScreenshot: "def", mechanical: { score: 90, issues: [] } });
  assert.equal(request.output_config.format.schema.properties.visualScore.maximum, undefined);
  assert.equal(request.output_config.effort, "low");
  assert.equal(request.max_tokens, 700);
  assert.equal(result.usage.input_tokens, 100);
  assert.equal(result.result.classification, "average");
});
