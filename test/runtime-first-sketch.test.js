import assert from "node:assert/strict";
import test from "node:test";
import { config } from "../server/config.js";
import { createRuntimeDependencies } from "../server/runtime.js";

test("first sketch uses Claude Haiku for brief and audit without a Groq key", () => {
  const original = {
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    GROQ_API_KEY: process.env.GROQ_API_KEY,
    TAVILY_API_KEY: process.env.TAVILY_API_KEY,
    PEXELS_API_KEY: process.env.PEXELS_API_KEY
  };

  process.env.ANTHROPIC_API_KEY = "anthropic-test-key";
  process.env.TAVILY_API_KEY = "tavily-test-key";
  process.env.PEXELS_API_KEY = "pexels-test-key";
  delete process.env.GROQ_API_KEY;

  try {
    const dependencies = createRuntimeDependencies({ firstSketch: true });
    assert.equal(config.firstSketch.briefModel, "claude-haiku-5-5");
    assert.equal(config.firstSketch.auditModel, "claude-haiku-5-5");
    assert.deepEqual(
      [dependencies.sketchBrief.provider, dependencies.sketchBrief.model],
      ["claude", "claude-haiku-5-5"]
    );
    assert.deepEqual(
      [dependencies.sketchAudit.provider, dependencies.sketchAudit.model],
      ["claude", "claude-haiku-5-5"]
    );
    assert.deepEqual(
      [dependencies.sketchHtml.provider, dependencies.sketchHtml.model],
      ["claude", "claude-sonnet-4-6"]
    );
  } finally {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
