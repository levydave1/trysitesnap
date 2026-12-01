function upstreamError(service, status, details = "") {
  const error = new Error(`${service} request failed (${status})${details ? `: ${details}` : ""}`);
  error.code = `${service.toUpperCase()}_UPSTREAM_ERROR`;
  error.status = 502;
  error.upstreamStatus = status;
  error.upstreamDetails = details;
  return error;
}

async function readJson(response) {
  const text = await response.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text.slice(0, 500) };
  }
}

async function requestJson(service, url, options, { allow = [], fetchImpl = fetch } = {}) {
  const response = await fetchImpl(url, options);
  const payload = await readJson(response);
  if (!response.ok && !allow.includes(response.status)) {
    throw upstreamError(
      service,
      response.status,
      payload.errors?.[0]?.message || payload.error?.message || payload.error || payload.raw || ""
    );
  }
  return { status: response.status, payload };
}

export function createMillionVerifierClient({ apiKey, endpoint, timeoutMs, fetchImpl = fetch }) {
  if (!apiKey) throw new Error("MILLIONVERIFIER_API_KEY is not configured");
  const baseUrl = endpoint || "https://api.millionverifier.com/api/v3/";
  return {
    async verifyEmail(email) {
      const url = new URL(baseUrl);
      url.searchParams.set("api", apiKey);
      url.searchParams.set("email", email);
      url.searchParams.set("timeout", String(Math.max(2, Math.min(60, Math.ceil(timeoutMs / 1000)))));
      let response;
      try {
        response = await fetchImpl(url, {
          headers: { Accept: "application/json" },
          signal: AbortSignal.timeout(timeoutMs)
        });
      } catch (error) {
        const timeout = error?.name === "TimeoutError" || error?.name === "AbortError";
        const wrapped = new Error(timeout ? "MillionVerifier request timed out" : "MillionVerifier request failed");
        wrapped.code = timeout ? "MILLIONVERIFIER_TIMEOUT" : "MILLIONVERIFIER_NETWORK_ERROR";
        wrapped.cause = error;
        throw wrapped;
      }
      const payload = await readJson(response);
      if (response.status === 429) {
        const error = upstreamError("millionverifier", response.status, payload.error || "rate_limited");
        error.code = "MILLIONVERIFIER_RATE_LIMIT";
        error.retryAfter = response.headers.get("retry-after") || "";
        error.upstreamPayload = payload;
        throw error;
      }
      if (!response.ok) {
        const error = upstreamError("millionverifier", response.status, payload.error || payload.raw || "");
        error.upstreamPayload = payload;
        throw error;
      }
      return payload;
    }
  };
}

export function createCloudflareClient({ accountId, apiToken, timeoutMs, fetchImpl = fetch }) {
  if (!apiToken) throw new Error("CLOUDFLARE_API_TOKEN is not configured");
  return {
    async checkDomains(domains) {
      const response = await fetchImpl(
        `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/registrar/domain-check`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiToken}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({ domains }),
          signal: AbortSignal.timeout(timeoutMs)
        }
      );
      const payload = await readJson(response);
      if (!response.ok || payload.success === false) {
        throw upstreamError(
          "cloudflare",
          response.status,
          payload.errors?.[0]?.message || payload.raw || ""
        );
      }
      return Array.isArray(payload.result?.domains) ? payload.result.domains : [];
    },
    async getRegistration(domain) {
      const response = await fetchImpl(
        `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/registrar/registrations/${encodeURIComponent(domain)}`,
        {
          headers: { Authorization: `Bearer ${apiToken}` },
          signal: AbortSignal.timeout(timeoutMs)
        }
      );
      if (response.status === 404) return null;
      const payload = await readJson(response);
      if (!response.ok || payload.success === false) {
        throw upstreamError("cloudflare", response.status, payload.errors?.[0]?.message || payload.raw || "");
      }
      return payload.result || null;
    },
    async registerDomain(registration) {
      const response = await fetchImpl(
        `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/registrar/registrations`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiToken}`,
            "Content-Type": "application/json",
            Prefer: "respond-async"
          },
          body: JSON.stringify(registration),
          signal: AbortSignal.timeout(timeoutMs)
        }
      );
      const payload = await readJson(response);
      if (![201, 202].includes(response.status) || payload.success === false) {
        throw upstreamError("cloudflare", response.status, payload.errors?.[0]?.message || payload.raw || "");
      }
      return { status: response.status, data: payload.result || {} };
    }
  };
}

export function createAirtableClient({ baseId, tableId, accessToken, timeoutMs, fetchImpl = fetch }) {
  if (!accessToken) throw new Error("AIRTABLE_ACCESS_TOKEN is not configured");
  return {
    async getRecord(recordId) {
      const response = await fetchImpl(
        `https://api.airtable.com/v0/${encodeURIComponent(baseId)}/${encodeURIComponent(tableId)}/${encodeURIComponent(recordId)}`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          signal: AbortSignal.timeout(timeoutMs)
        }
      );
      const payload = await readJson(response);
      if (!response.ok) {
        throw upstreamError("airtable", response.status, payload.error?.message || payload.error?.type || payload.raw || "");
      }
      return payload;
    },
    async getRecordFromTable(targetTableId, recordId) {
      const response = await fetchImpl(
        `https://api.airtable.com/v0/${encodeURIComponent(baseId)}/${encodeURIComponent(targetTableId)}/${encodeURIComponent(recordId)}`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          signal: AbortSignal.timeout(timeoutMs)
        }
      );
      const payload = await readJson(response);
      if (!response.ok) {
        throw upstreamError("airtable", response.status, payload.error?.message || payload.error?.type || payload.raw || "");
      }
      return payload;
    },
    async listRecords(targetTableId, options = {}) {
      const records = [];
      let offset = "";
      do {
        const url = new URL(`https://api.airtable.com/v0/${encodeURIComponent(baseId)}/${encodeURIComponent(targetTableId)}`);
        url.searchParams.set("pageSize", String(Math.min(100, Math.max(1, options.pageSize || 100))));
        if (options.returnFieldsByFieldId) url.searchParams.set("returnFieldsByFieldId", "true");
        if (options.filterByFormula) url.searchParams.set("filterByFormula", options.filterByFormula);
        for (const field of options.fields || []) url.searchParams.append("fields[]", field);
        for (const [index, sort] of (options.sort || []).entries()) {
          url.searchParams.set(`sort[${index}][field]`, sort.field);
          url.searchParams.set(`sort[${index}][direction]`, sort.direction || "asc");
        }
        if (offset) url.searchParams.set("offset", offset);
        const response = await fetchImpl(url, {
          headers: { Authorization: `Bearer ${accessToken}` },
          signal: AbortSignal.timeout(timeoutMs)
        });
        const payload = await readJson(response);
        if (!response.ok) {
          throw upstreamError("airtable", response.status, payload.error?.message || payload.error?.type || payload.raw || "");
        }
        records.push(...(Array.isArray(payload.records) ? payload.records : []));
        offset = payload.offset || "";
        if (options.maxRecords && records.length >= options.maxRecords) break;
        if (offset) await new Promise((resolve) => setTimeout(resolve, 225));
      } while (offset);
      return options.maxRecords ? records.slice(0, options.maxRecords) : records;
    },
    async updateRecordInTable(targetTableId, recordId, fields) {
      const response = await fetchImpl(
        `https://api.airtable.com/v0/${encodeURIComponent(baseId)}/${encodeURIComponent(targetTableId)}/${encodeURIComponent(recordId)}`,
        {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({ fields, typecast: false }),
          signal: AbortSignal.timeout(timeoutMs)
        }
      );
      const payload = await readJson(response);
      if (!response.ok) {
        throw upstreamError(
          "airtable",
          response.status,
          payload.error?.message || payload.error?.type || payload.raw || ""
        );
      }
      return payload;
    },
    async updateRecord(recordId, fields) {
      return this.updateRecordInTable(tableId, recordId, fields);
    },
    async createRecord(targetTableId, fields) {
      const response = await fetchImpl(
        `https://api.airtable.com/v0/${encodeURIComponent(baseId)}/${encodeURIComponent(targetTableId)}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({ fields, typecast: false }),
          signal: AbortSignal.timeout(timeoutMs)
        }
      );
      const payload = await readJson(response);
      if (!response.ok) {
        throw upstreamError(
          "airtable",
          response.status,
          payload.error?.message || payload.error?.type || payload.raw || ""
        );
      }
      return payload;
    },
    async createRecords(targetTableId, records, options = {}) {
      if (!Array.isArray(records) || records.length < 1 || records.length > 10) {
        throw new Error("Airtable batch must contain between 1 and 10 records");
      }
      const response = await fetchImpl(
        `https://api.airtable.com/v0/${encodeURIComponent(baseId)}/${encodeURIComponent(targetTableId)}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            records: records.map((fields) => ({ fields })),
            typecast: Boolean(options.typecast)
          }),
          signal: AbortSignal.timeout(timeoutMs)
        }
      );
      const payload = await readJson(response);
      if (!response.ok) {
        throw upstreamError(
          "airtable",
          response.status,
          payload.error?.message || payload.error?.type || payload.raw || ""
        );
      }
      return Array.isArray(payload.records) ? payload.records : [];
    }
  };
}

function firstOutscraperPlace(payload) {
  let data = payload?.data ?? payload;
  while (Array.isArray(data) && data.length === 1 && Array.isArray(data[0])) data = data[0];
  if (Array.isArray(data)) return data[0] || null;
  return data && typeof data === "object" && !data.error ? data : null;
}

export function createOutscraperClient({ apiKey, endpoint, timeoutMs, fetchImpl = fetch }) {
  if (!apiKey) throw new Error("OUTSCRAPER_API_KEY is not configured");
  function validResultsHost(hostname) {
    const host = String(hostname || "").toLowerCase();
    return host === "api.outscraper.com"
      || host === "api.outscraper.cloud"
      || (host.startsWith("api.") && (host.endsWith(".outscraper.com") || host.endsWith(".outscraper.cloud")));
  }

  function validResultsFile(url) {
    const host = String(url.hostname || "").toLowerCase();
    return /^s3\.[a-z0-9-]+\.backblazeb2\.com$/.test(host)
      && url.pathname.startsWith("/shared-data-files/results/")
      && url.pathname.toLowerCase().endsWith(".xlsx");
  }

  async function fetchOutscraperWorkbook(url) {
    const response = await fetchImpl(url, {
      redirect: "error",
      signal: AbortSignal.timeout(Math.max(timeoutMs, 90000))
    });
    if (!response.ok) throw upstreamError("outscraper", response.status, "result workbook download failed");
    const declaredSize = Number(response.headers.get("content-length") || 0);
    if (declaredSize > 50 * 1024 * 1024) throw upstreamError("outscraper", 413, "result workbook is too large");
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > 50 * 1024 * 1024) throw upstreamError("outscraper", 413, "result workbook is too large");
    const XLSX = await import("xlsx");
    const workbook = XLSX.read(bytes, { type: "buffer", cellDates: false });
    const firstSheet = workbook.SheetNames[0];
    const rows = firstSheet ? XLSX.utils.sheet_to_json(workbook.Sheets[firstSheet], { defval: null, raw: true }) : [];
    return { status: "Success", data: rows };
  }

  async function fetchOutscraperResults(url, attempts = 3) {
    let last;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const response = await fetchImpl(url, {
        headers: { "X-API-KEY": apiKey },
        signal: AbortSignal.timeout(Math.max(timeoutMs, 90000))
      });
      const payload = await readJson(response);
      last = { response, payload };
      if (response.ok || (response.status !== 429 && response.status < 500)) return last;
      if (attempt < attempts - 1) await new Promise((resolve) => setTimeout(resolve, 750 * (2 ** attempt)));
    }
    return last;
  }

  async function getRequestResults(resultsLocation) {
    const url = new URL(resultsLocation);
    if (url.protocol === "https:" && validResultsFile(url)) return fetchOutscraperWorkbook(url);
    if (url.protocol !== "https:" || !validResultsHost(url.hostname)) {
      const error = new Error("Invalid Outscraper results URL");
      error.status = 502;
      error.code = "OUTSCRAPER_RESULTS_URL_REJECTED";
      throw error;
    }

    const originalUrl = new URL(url);
    url.searchParams.set("flat", "true");
    url.searchParams.set("convertFileResult", "true");
    let { response, payload } = await fetchOutscraperResults(url);

    // Dashboard-generated task URLs have not always accepted API-only query
    // options. Retry the provider URL unchanged before treating the request as
    // failed. UI task results still default to JSON conversion.
    if (!response.ok && [400, 404, 422].includes(response.status)) {
      ({ response, payload } = await fetchOutscraperResults(originalUrl));
    }
    if (!response.ok) {
      throw upstreamError(
        "outscraper",
        response.status,
        payload.errorMessage || payload.error?.message || payload.error || payload.raw || ""
      );
    }
    return payload;
  }

  return {
    async searchPlace({ query, limit = 1, language = "en", region = "US" }) {
      const url = new URL(endpoint);
      url.searchParams.set("query", query);
      url.searchParams.set("limit", String(limit));
      url.searchParams.set("language", language);
      url.searchParams.set("region", region);
      url.searchParams.set("async", "false");
      const response = await fetchImpl(url, {
        headers: { "X-API-KEY": apiKey },
        signal: AbortSignal.timeout(timeoutMs)
      });
      const payload = await readJson(response);
      if (!response.ok) {
        throw upstreamError(
          "outscraper",
          response.status,
          payload.errorMessage || payload.error?.message || payload.error || payload.raw || ""
        );
      }
      return firstOutscraperPlace(payload);
    },
    getRequestResults,
    async startGoogleMapsSearch({
      queries,
      totalLimit,
      perQueryLimit = 15,
      skipPlaces = 20,
      language = "en",
      region = "US",
      enrichments = [],
      webhook
    }) {
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-API-KEY": apiKey
        },
        body: JSON.stringify({
          query: queries,
          limit: perQueryLimit,
          totalLimit,
          skipPlaces,
          dropDuplicates: true,
          language,
          region,
          enrichment: enrichments,
          webhook,
          async: true
        }),
        signal: AbortSignal.timeout(timeoutMs)
      });
      const payload = await readJson(response);
      if (!response.ok) {
        throw upstreamError(
          "outscraper",
          response.status,
          payload.errorMessage || payload.error?.message || payload.error || payload.raw || ""
        );
      }
      return payload;
    },
    async getRequestResultsById(requestId) {
      const id = String(requestId || "").trim();
      if (!/^[a-z0-9_-]{8,200}$/i.test(id)) throw new Error("Invalid Outscraper request ID");
      return getRequestResults(new URL(`/requests/${encodeURIComponent(id)}`, endpoint).toString());
    },
    async listFinishedRequests({ pageSize = 20, skip = 0 } = {}) {
      return this.listRequests({ type: "finished", pageSize, skip });
    },
    async listRequests({ type = "finished", pageSize = 20, skip = 0 } = {}) {
      if (!new Set(["active", "finished"]).has(type)) throw new Error("Invalid Outscraper request type");
      const url = new URL("/requests", endpoint);
      url.searchParams.set("type", type);
      url.searchParams.set("pageSize", String(Math.min(100, Math.max(1, Number(pageSize) || 20))));
      url.searchParams.set("skip", String(Math.max(0, Number(skip) || 0)));
      const { response, payload } = await fetchOutscraperResults(url);
      if (!response.ok) {
        throw upstreamError(
          "outscraper",
          response.status,
          payload.errorMessage || payload.error?.message || payload.error || payload.raw || ""
        );
      }
      return Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : [];
    }
  };
}

function modelJson(text, service) {
  const normalized = String(text || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    return JSON.parse(normalized);
  } catch {
    throw upstreamError(service, 200, "model returned invalid JSON");
  }
}

async function retryingJson(service, url, options, { timeoutMs, fetchImpl, attempts = 4 }) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetchImpl(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
      const payload = await readJson(response);
      if (response.ok) return payload;
      const details = payload.error?.message || payload.message || payload.error || payload.raw || "";
      if (response.status !== 429 && response.status < 500) {
        throw upstreamError(service, response.status, details);
      }
      lastError = upstreamError(service, response.status, details);
    } catch (error) {
      lastError = error;
      if (error.upstreamStatus && error.upstreamStatus !== 429 && error.upstreamStatus < 500) throw error;
    }
    if (attempt < attempts - 1) {
      await new Promise((resolve) => setTimeout(resolve, 750 * (2 ** attempt)));
    }
  }
  throw lastError;
}

export function createClaudeClient({ apiKey, model, timeoutMs, fetchImpl = fetch }) {
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not configured");
  return {
    async writeEmail({ system, user }) {
      const payload = await retryingJson("claude", "https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "anthropic-version": "2023-06-01",
          "x-api-key": apiKey
        },
        body: JSON.stringify({
          model,
          max_tokens: 1000,
          temperature: 0.8,
          system,
          messages: [{ role: "user", content: user }],
          output_config: {
            format: {
              type: "json_schema",
              schema: {
                type: "object",
                properties: { subject: { type: "string" }, body: { type: "string" } },
                required: ["subject", "body"],
                additionalProperties: false
              }
            }
          }
        })
      }, { timeoutMs, fetchImpl });
      const output = payload.content?.filter((part) => part.type === "text").map((part) => part.text || "").join("") || "";
      return modelJson(output, "claude");
    }
  };
}

export function createGroqClient({ apiKey, model, timeoutMs, minIntervalMs = 0, fetchImpl = fetch }) {
  if (!apiKey) throw new Error("GROQ_API_KEY is not configured");
  let nextRequestAt = 0;
  let rateQueue = Promise.resolve();
  async function waitForRateSlot() {
    const previous = rateQueue;
    let release;
    rateQueue = new Promise((resolve) => { release = resolve; });
    await previous;
    try {
      const waitMs = Math.max(0, nextRequestAt - Date.now());
      if (waitMs) await new Promise((resolve) => setTimeout(resolve, waitMs));
      nextRequestAt = Date.now() + Math.max(0, Number(minIntervalMs) || 0);
    } finally {
      release();
    }
  }
  async function complete({ system, user, temperature, maxTokens, responseFormat }) {
    let lastError;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        await waitForRateSlot();
        return await retryingJson("groq", "https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            model,
            temperature,
            max_completion_tokens: maxTokens,
            reasoning_effort: "low",
            include_reasoning: false,
            messages: [{ role: "system", content: system }, { role: "user", content: user }],
            response_format: responseFormat
          })
        }, { timeoutMs, fetchImpl, attempts: 1 });
      } catch (error) {
        lastError = error;
        const invalidStructuredOutput = error.upstreamStatus === 400
          && /validate json|failed_generation/i.test(String(error.upstreamDetails || error.message));
        const retryable = invalidStructuredOutput || error.upstreamStatus === 429 || error.upstreamStatus >= 500;
        if (!retryable) throw error;
      }
    }
    throw lastError;
  }
  return {
    async writeEmail({ system, user }) {
      const payload = await complete({
        system,
        user,
        temperature: 0.5,
        maxTokens: 1400,
        responseFormat: { type: "json_object" }
      });
      const result = modelJson(payload.choices?.[0]?.message?.content || "", "groq");
      if (typeof result.subject !== "string" || typeof result.body !== "string") {
        throw upstreamError("groq", 200, "model response is missing subject or body");
      }
      return { subject: result.subject, body: result.body };
    },
    async analyze({ system, user }) {
      const payload = await complete({
        system,
        user,
        temperature: 0.2,
        maxTokens: 1200,
        responseFormat: { type: "json_object" }
      });
      return modelJson(payload.choices?.[0]?.message?.content || "", "groq");
    }
  };
}

export function createClaudeTextClient({ apiKey, model, timeoutMs, attempts = 3, fetchImpl = fetch }) {
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not configured");
  return {
    provider: "claude",
    model,
    async generate({ system, user, maxTokens = 10000, temperature = 0.4 }) {
      const payload = await retryingJson("claude", "https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "anthropic-version": "2023-06-01",
          "x-api-key": apiKey
        },
        body: JSON.stringify({
          model,
          max_tokens: maxTokens,
          ...(/^claude-[a-z]+-5(?:-|$)/i.test(model) ? {} : { temperature }),
          system,
          messages: [{ role: "user", content: user }]
        })
      }, { timeoutMs, fetchImpl, attempts });
      return payload.content?.filter((part) => part.type === "text").map((part) => part.text || "").join("") || "";
    }
  };
}

export function createClaudeVisionClient({ apiKey, model, timeoutMs, attempts = 1, fetchImpl = fetch }) {
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not configured");
  async function analyzeBatch({ businessName, category, website, candidates }) {
    const content = [];
    for (const candidate of candidates) {
      content.push({
        type: "text",
        text: `IMAGE ${candidate.id}\nSource: ${candidate.source}\nPage: ${candidate.pageUrl || ""}\nAlt/context: ${(candidate.alt || candidate.context || "").slice(0, 500)}`
      });
      content.push({ type: "image", source: { type: "url", url: candidate.url } });
    }
    content.push({
      type: "text",
      text: `Analyze only what is visibly observable in each image for website placement. Business: ${businessName || "unknown"}. Category: ${category || "unknown"}. Official website: ${website || "unknown"}.

Return strict JSON only with this shape:
{"results":[{"id":"image_01","imageType":"storefront|team|service_work|interior|product|document|generic|logo|screenshot|map|unknown","businessSpecific":0,"visibleText":"","containsBusinessName":false,"looksGeneric":false,"isLogo":false,"isScreenshot":false,"isMap":false,"isDocument":false,"isTextHeavy":false,"qualityScore":0,"heroScore":0,"aboutScore":0,"serviceScore":0,"description":""}]}

Use scores from 0 to 100. businessSpecific means visible evidence connects the photo to this business, not merely that the source claims it. A clean storefront, team, real work, recognizable interior or product can score highly. Set imageType=document, isDocument=true and isTextHeavy=true for testimonials, thank-you letters, reviews, certificates, flyers, forms, screenshots of text, scans, photographed pages or any image whose main subject is written/printed text. These are never suitable as hero, about or service-card photos, so give all three placement scores 0. Generic isolated fixtures, anonymous stock-style workers and decorative objects score low for hero. Do not identify people. Include exactly one result for every supplied image ID.`
    });
    const payload = await retryingJson("claude", "https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "anthropic-version": "2023-06-01",
        "x-api-key": apiKey
      },
      body: JSON.stringify({
        model,
        max_tokens: 2200,
        temperature: 0.1,
        system: "You are a conservative visual asset auditor. Never infer business identity without visible evidence. Return valid JSON only.",
        messages: [{ role: "user", content }]
      })
    }, { timeoutMs, fetchImpl, attempts });
    const output = payload.content?.filter((part) => part.type === "text").map((part) => part.text || "").join("") || "";
    const parsed = modelJson(output, "claude");
    const allowed = new Set(candidates.map((candidate) => candidate.id));
    return (Array.isArray(parsed?.results) ? parsed.results : []).filter((result) => allowed.has(result?.id));
  }
  return {
    async analyze({ businessName, category, website, candidates }) {
      const selected = (candidates || []).filter((candidate) => /^https:\/\//i.test(String(candidate?.url || ""))).slice(0, 12);
      if (!selected.length) return { results: [] };
      const batches = [];
      for (let index = 0; index < selected.length; index += 2) batches.push(selected.slice(index, index + 2));
      const batchResults = await Promise.allSettled(batches.map((batch) => analyzeBatch({ businessName, category, website, candidates: batch })));
      const results = [];
      batchResults.forEach((result, index) => {
        if (result.status === "fulfilled") results.push(...result.value);
      });

      const initiallyAnalyzed = new Set(results.map((result) => result?.id).filter(Boolean));
      const missing = selected.filter((candidate) => !initiallyAnalyzed.has(candidate.id));
      if (missing.length) {
        const recovered = await Promise.allSettled(missing.map((candidate) => analyzeBatch({
          businessName,
          category,
          website,
          candidates: [candidate]
        })));
        recovered.forEach((result) => {
          if (result.status === "fulfilled") results.push(...result.value);
        });
      }

      const uniqueResults = [...new Map(results.filter((result) => result?.id).map((result) => [result.id, result])).values()];
      if (!uniqueResults.length) throw new Error("Claude image analysis failed for every candidate");
      const analyzedIds = new Set(uniqueResults.map((result) => result.id));
      return { results: uniqueResults, failedIds: selected.filter((candidate) => !analyzedIds.has(candidate.id)).map((candidate) => candidate.id) };
    }
  };
}

export function createClaudeSiteAuditClient({ apiKey, model, timeoutMs, fetchImpl = fetch }) {
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not configured");
  return {
    model,
    async analyze({ businessName, category, website, desktopScreenshot, mobileScreenshot, mechanical }) {
      if (!desktopScreenshot || !mobileScreenshot) throw new Error("Desktop and mobile screenshots are required");
      const content = [
        { type: "text", text: "Desktop screenshot:" },
        { type: "image", source: { type: "base64", media_type: "image/jpeg", data: desktopScreenshot } },
        { type: "text", text: "Mobile screenshot:" },
        { type: "image", source: { type: "base64", media_type: "image/jpeg", data: mobileScreenshot } },
        { type: "text", text: `Audit this existing local-business website as a cold-outreach qualification gate.\nBusiness: ${businessName || "unknown"}\nCategory: ${category || "unknown"}\nURL: ${website}\nMechanical score: ${mechanical.score}/100\nMechanical issues: ${(mechanical.issues || []).join(", ") || "none"}\n\nJudge only the visible site, not the business quality. Reject it from outreach only if it already looks current, trustworthy, clear, polished and genuinely mobile-friendly. Average, dated, generic, cluttered, visually weak or clearly improvable sites remain eligible. Be conservative about calling a site strong. Return strict JSON only.` }
      ];
      const payload = await retryingJson("claude", "https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": apiKey },
        body: JSON.stringify({
          model,
          max_tokens: 700,
          system: "You are a conservative visual website-quality classifier for local-business outreach. Return only the requested JSON.",
          messages: [{ role: "user", content }],
          output_config: { effort: "low", format: { type: "json_schema", schema: {
            type: "object",
            properties: {
              classification: { type: "string", enum: ["weak", "average", "strong"] },
              visualScore: { type: "integer" },
              confidence: { type: "integer" },
              criticalIssue: { type: "boolean" },
              summary: { type: "string" }
            },
            required: ["classification", "visualScore", "confidence", "criticalIssue", "summary"],
            additionalProperties: false
          } } }
        })
      }, { timeoutMs, fetchImpl, attempts: 2 });
      const output = payload.content?.filter((part) => part.type === "text").map((part) => part.text || "").join("") || "";
      try {
        return { result: modelJson(output, "claude"), usage: payload.usage || {}, model: payload.model || model };
      } catch {
        throw upstreamError("claude", 200, `model returned invalid JSON (stop=${payload.stop_reason || "unknown"}, chars=${output.length})`);
      }
    }
  };
}

export function createGroqTextClient({ apiKey, model, timeoutMs, attempts = 4, fetchImpl = fetch }) {
  if (!apiKey) throw new Error("GROQ_API_KEY is not configured");
  return {
    provider: "groq",
    model,
    async generate({ system, user, maxTokens = 10000, temperature = 0.3, json = false }) {
      const payload = await retryingJson("groq", "https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          temperature,
          max_completion_tokens: maxTokens,
          messages: [{ role: "system", content: system }, { role: "user", content: user }],
          ...(json ? { response_format: { type: "json_object" } } : {})
        })
      }, { timeoutMs, fetchImpl, attempts });
      return payload.choices?.[0]?.message?.content || "";
    }
  };
}

export function createTavilyClient({ apiKey, timeoutMs, fetchImpl = fetch }) {
  if (!apiKey) throw new Error("TAVILY_API_KEY is not configured");
  return {
    async search(query) {
      const { payload } = await requestJson("tavily", "https://api.tavily.com/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          api_key: apiKey,
          query,
          search_depth: "advanced",
          max_results: 10,
          include_images: true,
          include_answer: true,
          include_raw_content: true
        }),
        signal: AbortSignal.timeout(timeoutMs)
      }, { fetchImpl });
      return payload;
    }
  };
}

export function createPexelsClient({ apiKey, timeoutMs, fetchImpl = fetch }) {
  if (!apiKey) throw new Error("PEXELS_API_KEY is not configured");
  return {
    async search(query, page = 1) {
      const url = new URL("https://api.pexels.com/v1/search");
      url.searchParams.set("query", query);
      url.searchParams.set("per_page", "15");
      url.searchParams.set("page", String(page));
      url.searchParams.set("orientation", "landscape");
      const { payload } = await requestJson("pexels", url, {
        headers: { Authorization: apiKey },
        signal: AbortSignal.timeout(timeoutMs)
      }, { fetchImpl });
      return payload;
    }
  };
}

export function createInstantlyClient({ apiKey, timeoutMs, fetchImpl = fetch }) {
  if (!apiKey) throw new Error("INSTANTLY_API_KEY is not configured");
  const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
  const get = (path, query = {}) => {
    const url = new URL(`https://api.instantly.ai/api/v2/${path}`);
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
    }
    return retryingJson("instantly", url, { headers }, { timeoutMs, fetchImpl });
  };
  return {
    async createLead(lead) {
      return retryingJson("instantly", "https://api.instantly.ai/api/v2/leads", {
        method: "POST",
        headers,
        body: JSON.stringify({ ...lead, verify_leads_on_import: false })
      }, { timeoutMs, fetchImpl });
    },
    async listLeads(query = {}) {
      return retryingJson("instantly", "https://api.instantly.ai/api/v2/leads/list", {
        method: "POST",
        headers,
        body: JSON.stringify(query)
      }, { timeoutMs, fetchImpl });
    },
    async listAccounts(query = {}) {
      return get("accounts", { limit: 100, ...query });
    },
    async listWebhooks(query = {}) {
      return get("webhooks", { limit: 100, ...query });
    },
    async createWebhook(webhook) {
      return retryingJson("instantly", "https://api.instantly.ai/api/v2/webhooks", {
        method: "POST",
        headers,
        body: JSON.stringify(webhook)
      }, { timeoutMs, fetchImpl });
    },
    async getEmail(id) {
      return get(`emails/${encodeURIComponent(id)}`);
    },
    async listEmails(query = {}) {
      return get("emails", query);
    },
    async replyToEmail(message) {
      return retryingJson("instantly", "https://api.instantly.ai/api/v2/emails/reply", {
        method: "POST",
        headers,
        body: JSON.stringify(message)
      }, { timeoutMs, fetchImpl });
    }
  };
}

export function createVercelDeliveryClient({ projectId, teamId, token, timeoutMs, fetchImpl = fetch, sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  if (!token) throw new Error("VERCEL_DELIVERY_TOKEN is not configured");
  const query = `teamId=${encodeURIComponent(teamId)}`;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  async function call(path, method, body, allow = []) {
    const response = await fetchImpl(`https://api.vercel.com${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const payload = await readJson(response);
    if (!response.ok && !allow.includes(response.status)) {
      throw upstreamError("vercel", response.status, payload.error?.message || payload.error?.code || payload.raw || "");
    }
    return { status: response.status, payload };
  }

  return {
    async deployHtml(html, name = "corp-preview") {
      const { payload } = await call(
        `/v13/deployments?projectId=${encodeURIComponent(projectId)}&${query}&skipAutoDetectionConfirmation=1`,
        "POST",
        { name, files: [{ file: "index.html", data: html }], projectSettings: { framework: null } }
      );
      return payload;
    },
    async getDeployment(deploymentId) {
      const { payload } = await call(
        `/v13/deployments/${encodeURIComponent(deploymentId)}?${query}`,
        "GET"
      );
      return payload;
    },
    async waitUntilReady(deploymentId, { attempts = 30, intervalMs = 1000 } = {}) {
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        const deployment = await this.getDeployment(deploymentId);
        if (deployment.readyState === "READY") return deployment;
        if (["ERROR", "CANCELED"].includes(deployment.readyState)) {
          throw new Error(`Vercel deployment ended in ${deployment.readyState}`);
        }
        await sleepImpl(intervalMs);
      }
      throw new Error("Vercel deployment did not become ready in time");
    },
    async addProjectDomain(domain) {
      return call(
        `/v10/projects/${encodeURIComponent(projectId)}/domains?${query}`,
        "POST",
        { name: domain },
        [409]
      );
    },
    async assignAlias(deploymentId, domain, { attempts = 8, intervalMs = 2000 } = {}) {
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        try {
          const { payload } = await call(
            `/v2/deployments/${encodeURIComponent(deploymentId)}/aliases?${query}`,
            "POST",
            { alias: domain }
          );
          return payload;
        } catch (error) {
          const certificatePending = error.upstreamStatus === 400 && /missing (?:an? )?ssl certificate/i.test(error.upstreamDetails || "");
          if (!certificatePending || attempt === attempts - 1) throw error;
          await sleepImpl(intervalMs);
        }
      }
    }
  };
}

export function createTelegramClient({ botToken, chatId, timeoutMs, fetchImpl = fetch }) {
  if (!botToken) throw new Error("TELEGRAM_BOT_TOKEN is not configured");
  return {
    async send(text) {
      const response = await fetchImpl(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text }),
        signal: AbortSignal.timeout(timeoutMs)
      });
      const payload = await readJson(response);
      if (!response.ok || payload.ok === false) {
        throw upstreamError("telegram", response.status, payload.description || payload.raw || "");
      }
      return payload.result;
    }
  };
}

export function createMailRelayClient({ url, secret, from, timeoutMs, fetchImpl = fetch }) {
  if (!url || !secret) throw new Error("MAIL_RELAY_URL and MAIL_RELAY_SECRET are not configured");
  return {
    async send({ to, subject, html }) {
      const { payload } = await requestJson("mail", url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ secret, from, to, subject, html }),
        signal: AbortSignal.timeout(timeoutMs)
      }, { fetchImpl });
      if (payload.success === false) throw upstreamError("mail", 500, payload.error || "relay rejected request");
      return payload;
    }
  };
}

