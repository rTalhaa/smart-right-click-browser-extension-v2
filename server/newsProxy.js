"use strict";

const http = require("http");

const PORT = Number(process.env.PORT || 8787);
const API_TIMEOUT_MS = Number(process.env.API_TIMEOUT_MS || 12000);
const TRUSTED_NEWS_DOMAINS = [
  "reuters.com",
  "apnews.com",
  "bbc.com",
  "nytimes.com",
  "wsj.com",
  "bloomberg.com",
  "ft.com",
  "theguardian.com",
  "washingtonpost.com",
  "npr.org"
];
const TRACKING_QUERY_PARAMS = new Set([
  "fbclid",
  "gclid",
  "gbraid",
  "mc_cid",
  "mc_eid",
  "msclkid",
  "ref",
  "spm",
  "utm_campaign",
  "utm_content",
  "utm_medium",
  "utm_source",
  "utm_term"
]);
const NEWS_TIME_RANGE_TO_DAYS = {
  "24h": 1,
  "7d": 7,
  "30d": 30
};

function createServer() {
  return http.createServer(async (request, response) => {
  setCorsHeaders(response);

  if (request.method === "OPTIONS") {
    response.writeHead(204);
    response.end();
    return;
  }

  if (request.method === "GET" && request.url === "/health") {
    sendJson(response, 200, {
      ok: true,
      providers: getConfiguredProviderNames()
    });
    return;
  }

  if (request.method !== "POST" || request.url !== "/scan-news") {
    sendJson(response, 404, { ok: false, error: "Not found." });
    return;
  }

  try {
    const body = await readJsonBody(request);
    const text = String(body.text || "").replace(/\s+/g, " ").trim();
    const filters = normalizeNewsFilters(body.filters || {});

    if (!text) {
      sendJson(response, 400, { ok: false, error: "A non-empty text value is required." });
      return;
    }

    const result = await fetchNegativeNews(text, filters);
    sendJson(response, 200, result);
  } catch (error) {
    const status = error.code === "NO_NEWS_PROVIDERS" ? 503 : error.code === "NEWS_TIMEOUT" ? 504 : 500;
    sendJson(response, status, {
      ok: false,
      error: getPublicErrorMessage(error),
      code: error.code || "NEWS_PROXY_ERROR"
    });
  }
  });
}

if (require.main === module) {
  createServer().listen(PORT, () => {
    console.log(`Smart Right-Click news proxy listening on http://localhost:${PORT}`);
  });
}

function setCorsHeaders(response) {
  response.setHeader("Access-Control-Allow-Origin", "*");
  response.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  response.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

function sendJson(response, status, payload) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(payload));
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    let body = "";

    request.on("data", (chunk) => {
      body += chunk;

      if (body.length > 16 * 1024) {
        reject(new Error("Request body is too large."));
        request.destroy();
      }
    });

    request.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (_error) {
        reject(new Error("Request body must be valid JSON."));
      }
    });

    request.on("error", reject);
  });
}

async function fetchNegativeNews(text, filters) {
  const providers = getConfiguredNewsProviders();

  if (!providers.length) {
    const error = new Error("No news providers are configured.");
    error.code = "NO_NEWS_PROVIDERS";
    throw error;
  }

  const providerResults = await Promise.all(
    providers.map(async (provider) => {
      try {
        const articles = await provider.fetch(text, filters);
        return { name: provider.name, articles, error: null };
      } catch (error) {
        console.warn(`${provider.name} failed during aggregate fetch.`, error);
        return { name: provider.name, articles: [], error };
      }
    })
  );

  const providerErrors = providerResults
    .filter((item) => item.error)
    .map((item) => ({
      name: item.name,
      message: item.error && item.error.message ? item.error.message : "Request failed",
      code: item.error && item.error.code ? item.error.code : ""
    }));
  const providersUsed = providerResults
    .filter((item) => item.articles.length > 0)
    .map((item) => item.name);

  if (!providersUsed.length && providerErrors.length === providers.length) {
    const aggregateError = new Error(providerErrors.map((item) => `${item.name}: ${item.message}`).join(" | "));
    aggregateError.code = providerErrors.every((item) => item.code === "REQUEST_TIMEOUT")
      ? "NEWS_TIMEOUT"
      : "ALL_NEWS_PROVIDERS_FAILED";
    throw aggregateError;
  }

  return {
    articles: mergeArticlesWithProviderAttribution(providerResults).slice(0, 8),
    providersUsed,
    providerErrors,
    filters: {
      timeRange: filters.timeRange,
      highQuality: filters.highQuality
    }
  };
}

async function fetchFromGNews(text, filters) {
  const url = new URL("https://gnews.io/api/v4/search");
  url.searchParams.set("q", buildGNewsQuery(text));
  url.searchParams.set("lang", "en");
  url.searchParams.set("max", "8");
  url.searchParams.set("from", buildIsoFromDate(filters.days));
  url.searchParams.set("apikey", process.env.GNEWS_API_KEY);

  const response = await fetchWithTimeout(url.toString(), { label: "GNews request" });

  if (!response.ok) {
    throw new Error(`GNews request failed with status ${response.status}`);
  }

  const data = await response.json();
  const articles = Array.isArray(data.articles) ? data.articles : [];

  return applyQualityFilter(articles.map((article) => ({
    title: article.title,
    url: article.url,
    source: article.source && article.source.name,
    publishedAt: article.publishedAt,
    isTrustedSource: isTrustedNewsDomain(getArticleHostname(article.url))
  })).filter(isValidArticle), filters).slice(0, 5);
}

async function fetchFromNewsApi(text, filters) {
  const url = new URL("https://newsapi.org/v2/everything");
  url.searchParams.set("q", buildNewsApiQuery(text));
  url.searchParams.set("language", "en");
  url.searchParams.set("pageSize", "8");
  url.searchParams.set("sortBy", "relevancy");
  url.searchParams.set("from", buildIsoFromDate(filters.days));

  if (filters.highQuality) {
    url.searchParams.set("domains", TRUSTED_NEWS_DOMAINS.join(","));
  }

  url.searchParams.set("apiKey", process.env.NEWS_API_KEY);

  const response = await fetchWithTimeout(url.toString(), { label: "NewsAPI request" });

  if (!response.ok) {
    throw new Error(`NewsAPI request failed with status ${response.status}`);
  }

  const data = await response.json();

  if (data.status === "error") {
    throw new Error(data.message || "NewsAPI returned an error.");
  }

  const articles = Array.isArray(data.articles) ? data.articles : [];

  return applyQualityFilter(articles.map((article) => ({
    title: article.title,
    url: article.url,
    source: article.source && article.source.name,
    publishedAt: article.publishedAt,
    isTrustedSource: isTrustedNewsDomain(getArticleHostname(article.url))
  })).filter(isValidArticle), filters).slice(0, 5);
}

function getConfiguredNewsProviders() {
  const providers = [];

  if (isConfiguredApiKey(process.env.GNEWS_API_KEY)) {
    providers.push({ name: "GNews", fetch: fetchFromGNews });
  }

  if (isConfiguredApiKey(process.env.NEWS_API_KEY)) {
    providers.push({ name: "NewsAPI", fetch: fetchFromNewsApi });
  }

  return providers;
}

function getConfiguredProviderNames() {
  return getConfiguredNewsProviders().map((provider) => provider.name);
}

function normalizeNewsFilters(filtersInput) {
  const timeRange = filtersInput && typeof filtersInput.timeRange === "string" ? filtersInput.timeRange.trim().toLowerCase() : "7d";
  const normalizedTimeRange = NEWS_TIME_RANGE_TO_DAYS[timeRange] ? timeRange : "7d";

  return {
    timeRange: normalizedTimeRange,
    days: NEWS_TIME_RANGE_TO_DAYS[normalizedTimeRange],
    highQuality: Boolean(filtersInput && filtersInput.highQuality)
  };
}

function buildIsoFromDate(days) {
  const rangeDays = Number(days) || 7;
  const fromDate = new Date(Date.now() - rangeDays * 24 * 60 * 60 * 1000);
  return fromDate.toISOString();
}

function buildGNewsQuery(text) {
  return `"${sanitizeSearchText(text)}" (controversy OR scandal OR lawsuit)`;
}

function buildNewsApiQuery(text) {
  return `"${sanitizeSearchText(text)}" AND (controversy OR scandal OR lawsuit)`;
}

function sanitizeSearchText(text) {
  return String(text || "").replace(/["\r\n]/g, " ").replace(/\s+/g, " ").trim();
}

async function fetchWithTimeout(input, options = {}) {
  const timeoutMs = Math.max(1, Number(options.timeoutMs) || API_TIMEOUT_MS);
  const label = options.label || "Request";
  const { label: _label, timeoutMs: _timeoutMs, ...fetchOptions } = options;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort();
  }, timeoutMs);

  try {
    return await fetch(input, {
      ...fetchOptions,
      signal: controller.signal
    });
  } catch (error) {
    if (error && error.name === "AbortError") {
      const timeoutError = new Error(`${label} timed out after ${timeoutMs}ms.`);
      timeoutError.code = "REQUEST_TIMEOUT";
      throw timeoutError;
    }

    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
}

function applyQualityFilter(articles, filters) {
  if (!filters.highQuality) {
    return articles;
  }

  return articles.filter((article) => isTrustedNewsDomain(getArticleHostname(article.url)));
}

function getArticleHostname(url) {
  try {
    return new URL(url).hostname.replace(/^www\./i, "").toLowerCase();
  } catch (_error) {
    return "";
  }
}

function isTrustedNewsDomain(hostname) {
  if (!hostname) {
    return false;
  }

  return TRUSTED_NEWS_DOMAINS.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
}

function isConfiguredApiKey(value) {
  return Boolean(value && !String(value).startsWith("YOUR_") && value !== "PASTE_KEY_HERE");
}

function isValidArticle(article) {
  return Boolean(article.title && article.url);
}

function mergeArticlesWithProviderAttribution(providerResults) {
  const merged = [];
  const indexByKey = new Map();

  providerResults.forEach((result) => {
    result.articles.forEach((article) => {
      const key = normalizeArticleKey(article);
      const existingIndex = indexByKey.get(key);

      if (existingIndex === undefined) {
        indexByKey.set(key, merged.length);
        merged.push({
          ...article,
          canonicalUrl: canonicalizeArticleUrl(article.url),
          providers: [result.name],
          provider: result.name
        });
        return;
      }

      const existing = merged[existingIndex];

      if (!existing.providers.includes(result.name)) {
        existing.providers.push(result.name);
      }

      mergeArticleFields(existing, article);
    });
  });

  return rankMergedArticles(merged);
}

function normalizeArticleKey(article) {
  const urlKey = canonicalizeArticleUrl(article.url);

  if (urlKey) {
    return `url:${urlKey}`;
  }

  return `title:${normalizeArticleTitle(article.title)}`;
}

function canonicalizeArticleUrl(rawUrl) {
  if (!rawUrl) {
    return "";
  }

  try {
    const url = new URL(String(rawUrl).trim());
    url.hash = "";
    url.protocol = url.protocol.toLowerCase();
    url.hostname = url.hostname.replace(/^www\./i, "").toLowerCase();

    if ((url.protocol === "https:" && url.port === "443") || (url.protocol === "http:" && url.port === "80")) {
      url.port = "";
    }

    const sortedParams = Array.from(url.searchParams.entries())
      .filter(([key]) => !isTrackingQueryParam(key))
      .sort(([leftKey, leftValue], [rightKey, rightValue]) => leftKey.localeCompare(rightKey) || leftValue.localeCompare(rightValue));

    url.search = "";
    sortedParams.forEach(([key, value]) => {
      url.searchParams.append(key, value);
    });

    url.pathname = normalizeArticlePath(url.pathname);
    return url.toString().replace(/\/$/, "");
  } catch (_error) {
    return String(rawUrl).trim().toLowerCase();
  }
}

function normalizeArticlePath(pathname) {
  const normalizedPath = decodeURIComponent(pathname || "/")
    .replace(/\/{2,}/g, "/")
    .replace(/\/$/, "");
  const cleanPath = normalizedPath || "/";

  if (/%[0-9a-f]{2}/i.test(pathname || "")) {
    return encodeURI(cleanPath);
  }

  return cleanPath;
}

function isTrackingQueryParam(key) {
  const normalizedKey = String(key || "").trim().toLowerCase();
  return TRACKING_QUERY_PARAMS.has(normalizedKey) || normalizedKey.startsWith("utm_");
}

function normalizeArticleTitle(title) {
  return String(title || "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function mergeArticleFields(existing, incoming) {
  if (!existing.source && incoming.source) {
    existing.source = incoming.source;
  }

  if (!existing.publishedAt && incoming.publishedAt) {
    existing.publishedAt = incoming.publishedAt;
  }

  if (isTrustedNewsDomain(getArticleHostname(incoming.url)) && !isTrustedNewsDomain(getArticleHostname(existing.url))) {
    existing.url = incoming.url;
    existing.canonicalUrl = canonicalizeArticleUrl(incoming.url);
    existing.source = incoming.source || existing.source;
  }
}

function rankMergedArticles(articles) {
  return articles
    .map((article, index) => ({
      article,
      index,
      score: getArticleRankScore(article)
    }))
    .sort((left, right) => {
      if (right.score !== left.score) {
        return right.score - left.score;
      }

      const rightDate = getArticleTimestamp(right.article.publishedAt);
      const leftDate = getArticleTimestamp(left.article.publishedAt);

      if (rightDate !== leftDate) {
        return rightDate - leftDate;
      }

      const rightProviders = right.article.providers ? right.article.providers.length : 0;
      const leftProviders = left.article.providers ? left.article.providers.length : 0;

      if (rightProviders !== leftProviders) {
        return rightProviders - leftProviders;
      }

      return normalizeArticleTitle(left.article.title).localeCompare(normalizeArticleTitle(right.article.title)) || left.index - right.index;
    })
    .map((item) => item.article);
}

function getArticleRankScore(article) {
  const providerOverlapScore = Math.max(0, ((article.providers || []).length - 1) * 30);
  const sourceQualityScore = isTrustedNewsDomain(getArticleHostname(article.url)) ? 20 : 0;
  const recencyScore = getRecencyScore(article.publishedAt);
  return providerOverlapScore + sourceQualityScore + recencyScore;
}

function getRecencyScore(publishedAt) {
  const timestamp = getArticleTimestamp(publishedAt);

  if (!timestamp) {
    return 0;
  }

  const ageHours = Math.max(0, (Date.now() - timestamp) / (60 * 60 * 1000));

  if (ageHours <= 24) {
    return 24;
  }

  if (ageHours <= 7 * 24) {
    return 14;
  }

  if (ageHours <= 30 * 24) {
    return 6;
  }

  return 1;
}

function getArticleTimestamp(publishedAt) {
  const timestamp = Date.parse(publishedAt || "");
  return Number.isNaN(timestamp) ? 0 : timestamp;
}

function getPublicErrorMessage(error) {
  if (error.code === "NO_NEWS_PROVIDERS") {
    return "No news providers are configured on the proxy.";
  }

  if (error.code === "NEWS_TIMEOUT") {
    return "News providers took too long to respond.";
  }

  return "Unable to scan coverage right now.";
}

module.exports = {
  buildGNewsQuery,
  buildNewsApiQuery,
  canonicalizeArticleUrl,
  createServer,
  mergeArticlesWithProviderAttribution,
  normalizeNewsFilters
};
