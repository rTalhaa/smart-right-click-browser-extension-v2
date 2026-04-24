"use strict";

/*
  background.js (MV3 service worker)
  ----------------------------------
  V2 flow:
  1) User highlights text and chooses "Analyze Selection".
  2) We capture info.selectionText from the context menu event.
  3) We inject contentScript.js + overlay.css into the active tab.
  4) The content overlay asks this service worker for Wikipedia/Wikidata/news data.

  Why fetch from the service worker:
  Content scripts live inside the target page. Keeping provider calls here keeps the
  API integration in the extension context and avoids page-origin CORS surprises.
*/

try {
  // Backward compatibility for older local config.js files that used window.CONFIG.
  if (!globalThis.window) {
    globalThis.window = globalThis;
  }

  importScripts("config.js");
} catch (error) {
  console.warn("config.js was not loaded. News scanning will require configured API keys.", error);
}

const MENU_ID = "analyze-selection";
const MENU_TITLE = "Analyze Selection";
const FALLBACK_VALUE = "Not available";
const NEWS_TIME_RANGE_TO_DAYS = {
  "24h": 1,
  "7d": 7,
  "30d": 30
};
const API_TIMEOUT_MS = 12000;
const CANDIDATE_MAX_SEARCH_RESULTS = 5;
const CANDIDATE_MAX_PICKER_OPTIONS = 3;
const CANDIDATE_PICKER_SCORE_RATIO = 1.35;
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
const CACHE_LIMITS = {
  summary: { maxSize: 120, ttlMs: 24 * 60 * 60 * 1000 },
  wikidata: { maxSize: 120, ttlMs: 24 * 60 * 60 * 1000 },
  label: { maxSize: 400, ttlMs: 7 * 24 * 60 * 60 * 1000 }
};
const summaryCache = createBoundedCache("summaryCache", CACHE_LIMITS.summary);
const wikidataCache = createBoundedCache("wikidataCache", CACHE_LIMITS.wikidata);
const labelCache = createBoundedCache("labelCache", CACHE_LIMITS.label);
const PLACE_WORDS = /\b(city|country|state|province|river|mountain|mount|ocean|sea|lake|bay|valley|island|republic|kingdom|capital)\b/i;
const ORG_HINTS = /\b(inc|corp|corporation|company|co|ltd|llc|plc|group|bank|motors|labs|technologies|technology|tech|university)\b/i;
const HUMAN_QID = "Q5";
const KNOWN_PLACES = new Set([
  "paris",
  "london",
  "new york",
  "los angeles",
  "tokyo",
  "berlin",
  "rome",
  "delhi",
  "islamabad",
  "pakistan",
  "india",
  "united states",
  "usa",
  "uk",
  "united kingdom",
  "france",
  "germany",
  "italy",
  "china",
  "japan"
]);
const ENTITY_TYPE_LABELS = {
  person: "Person",
  country: "Country",
  place: "Place",
  organization: "Organization",
  work: "Creative work",
  other: "Other"
};
const CLASSIFIER_PATTERNS = {
  country: /\b(country|sovereign state|member state|nation state)\b/i,
  place: /\b(city|capital|commune|municipality|town|village|settlement|administrative territorial entity|state|province|region|river|mountain|island|lake|sea|ocean|airport)\b/i,
  organization: /\b(organization|company|business|enterprise|corporation|university|school|agency|institution|bank|club|team|political party|government agency|nonprofit|newspaper)\b/i,
  work: /\b(creative work|written work|book|novel|film|song|album|television series|painting|software|video game|publication|newspaper)\b/i
};

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    createContextMenuItems();
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== MENU_ID) {
    return;
  }

  const text = (info.selectionText || "").trim();
  const requestId = createRequestId();
  const payload = {
    id: requestId,
    text,
    action: MENU_ID,
    entityType: detectEntityType(text),
    createdAt: Date.now()
  };

  showOverlayInTab(tab, payload);
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message.type !== "string") {
    return false;
  }

  if (message.type === "SMART_RIGHT_CLICK_GET_ENTITY") {
    handleEntityRequest(message.text, message.candidate)
      .then((data) => sendResponse({ ok: true, data }))
      .catch((error) => {
        console.error("Entity request failed:", error);
        sendResponse({ ok: false, error: getEntityErrorMessage(error) });
      });
    return true;
  }

  if (message.type === "SMART_RIGHT_CLICK_SEARCH_CANDIDATES") {
    searchEntityCandidates(message.text || "")
      .then((data) => sendResponse({ ok: true, data }))
      .catch((error) => {
        console.error("Candidate search failed:", error);
        sendResponse({ ok: false, error: getCandidateErrorMessage(error) });
      });
    return true;
  }

  if (message.type === "SMART_RIGHT_CLICK_SCAN_NEWS") {
    fetchNegativeNews(message.text || "", message.filters || {})
      .then((data) => sendResponse({ ok: true, data }))
      .catch((error) => {
        console.error("Negative news request failed:", error);
        sendResponse({ ok: false, error: getNewsErrorMessage(error) });
      });
    return true;
  }

  return false;
});

function createContextMenuItems() {
  chrome.contextMenus.create({
    id: MENU_ID,
    title: MENU_TITLE,
    contexts: ["selection"]
  });
}

async function showOverlayInTab(tab, payload) {
  if (!tab || !tab.id || !isInjectableTab(tab.url)) {
    console.warn("Overlay injection skipped: tab is not injectable.");
    return;
  }

  try {
    await Promise.all([
      chrome.scripting.insertCSS({
        target: { tabId: tab.id },
        files: ["overlay.css"]
      }),
      chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ["contentScript.js"]
      })
    ]);

    await chrome.tabs.sendMessage(tab.id, {
      type: "SMART_RIGHT_CLICK_SHOW_OVERLAY",
      payload
    });
  } catch (error) {
    console.error("Unable to inject overlay on this tab.", error);
  }
}

function isInjectableTab(url) {
  return /^https?:\/\//i.test(url || "");
}

function createRequestId() {
  const timestamp = Date.now();
  const suffix = Math.random().toString(36).slice(2, 8);
  return `req_${timestamp}_${suffix}`;
}

function detectEntityType(text) {
  const cleanText = (text || "").replace(/\s+/g, " ").trim();
  const lowerText = cleanText.toLowerCase();

  if (!cleanText) {
    return "Other";
  }

  if (PLACE_WORDS.test(cleanText) || KNOWN_PLACES.has(lowerText)) {
    return "Place";
  }

  if (ORG_HINTS.test(cleanText)) {
    return "Other";
  }

  const capitalizedWords = cleanText.match(/\b[A-Z][a-z]+(?:['-][A-Z]?[a-z]+)?\b/g) || [];

  if (capitalizedWords.length >= 2) {
    return "Person";
  }

  return "Other";
}

async function handleEntityRequest(text, candidate) {
  const cleanText = (text || "").trim();
  const normalizedCandidate = normalizeCandidateInput(candidate);
  const queryText = normalizedCandidate.queryText || cleanText;

  if (!queryText) {
    return {
      summary: {
        title: "No selection",
        summary: "No selected text was captured. Highlight text and try again."
      },
      card: buildBaseEntityCard(queryText)
    };
  }

  let summary = null;

  if (normalizedCandidate.wikibaseItemId) {
    try {
      summary = await fetchWikipediaSummaryByWikibaseId(normalizedCandidate.wikibaseItemId);
    } catch (error) {
      console.warn("Direct candidate summary lookup failed. Falling back to text search.", error);
    }
  }

  if (!summary) {
    summary = await fetchWikipediaSummary(queryText);
  }

  const card = await fetchEntityCardData(queryText, summary);

  return {
    summary: buildSummaryViewModel(queryText, summary),
    card
  };
}

function normalizeCandidateInput(candidate) {
  if (!candidate || typeof candidate !== "object") {
    return { wikibaseItemId: "", queryText: "" };
  }

  return {
    wikibaseItemId: typeof candidate.wikibaseItemId === "string" ? candidate.wikibaseItemId.trim() : "",
    queryText: typeof candidate.queryText === "string" ? candidate.queryText.trim() : ""
  };
}

async function searchEntityCandidates(text) {
  const cleanText = String(text || "").trim();

  if (!cleanText) {
    return { candidates: [], shouldShowPicker: false };
  }

  const url = new URL("https://en.wikipedia.org/w/api.php");
  url.searchParams.set("action", "query");
  url.searchParams.set("list", "search");
  url.searchParams.set("srsearch", cleanText);
  url.searchParams.set("srlimit", String(CANDIDATE_MAX_SEARCH_RESULTS));
  url.searchParams.set("srprop", "snippet");
  url.searchParams.set("format", "json");
  url.searchParams.set("origin", "*");

  const response = await fetchWithTimeout(url.toString(), { label: "Wikipedia candidate search" });

  if (!response.ok) {
    throw new Error(`Wikipedia candidate search failed with status ${response.status}`);
  }

  const data = await response.json();
  const matches = data && data.query && Array.isArray(data.query.search) ? data.query.search : [];
  const rankedMatches = rankCandidateMatches(matches, cleanText);
  const hydrated = await hydrateCandidateMatches(rankedMatches);
  const candidates = dedupeCandidates(hydrated)
    .sort((left, right) => right.rankingScore - left.rankingScore || left.title.localeCompare(right.title))
    .slice(0, CANDIDATE_MAX_PICKER_OPTIONS)
    .map(({ rankingScore: _rankingScore, searchScore: _searchScore, similarityScore: _similarityScore, hydrationError: _hydrationError, ...candidate }) => candidate);

  return {
    candidates,
    shouldShowPicker: shouldShowCandidatePicker(cleanText, rankedMatches, candidates.length)
  };
}

function rankCandidateMatches(matches, query) {
  const baseMatches = matches
    .slice(0, CANDIDATE_MAX_SEARCH_RESULTS)
    .map((match, index) => ({
      title: typeof match.title === "string" ? match.title : "",
      snippet: stripHtml(match.snippet || ""),
      rawSearchScore: typeof match.score === "number" ? match.score : Math.max(1, CANDIDATE_MAX_SEARCH_RESULTS - index),
      originalIndex: index
    }))
    .filter((match) => Boolean(match.title));
  const maxSearchScore = Math.max(1, ...baseMatches.map((match) => match.rawSearchScore));

  return baseMatches
    .map((match) => {
      const searchScore = match.rawSearchScore / maxSearchScore;
      const similarityScore = scoreTitleSimilarity(query, match.title);

      return {
        ...match,
        score: searchScore,
        searchScore,
        similarityScore,
        rankingScore: searchScore * 0.65 + similarityScore * 0.35
      };
    })
    .sort((left, right) => (
      right.rankingScore - left.rankingScore
      || right.searchScore - left.searchScore
      || left.title.localeCompare(right.title)
      || left.originalIndex - right.originalIndex
    ));
}

async function hydrateCandidateMatches(rankedMatches) {
  const settled = await Promise.allSettled(
    rankedMatches.map((match) => hydrateCandidateMatch(match))
  );

  return settled
    .map((result, index) => {
      if (result.status === "fulfilled") {
        return result.value;
      }

      const match = rankedMatches[index];
      console.warn("Candidate summary hydration failed. Falling back to search snippet.", result.reason);
      return buildFallbackCandidate(match, result.reason);
    })
    .filter(Boolean);
}

async function hydrateCandidateMatch(match) {
  const summary = await fetchWikipediaSummary(match.title);
  const title = summary && summary.title ? summary.title : match.title;

  return {
    id: summary && summary.wikibaseItemId ? summary.wikibaseItemId : "",
    title,
    description: buildCandidateDescription(summary, match.snippet),
    imageUrl: summary && summary.imageUrl ? summary.imageUrl : "",
    queryText: title,
    searchScore: match.searchScore,
    similarityScore: match.similarityScore,
    rankingScore: match.rankingScore,
    hydrationError: false
  };
}

function buildFallbackCandidate(match, error) {
  if (!match || !match.title) {
    return null;
  }

  return {
    id: "",
    title: match.title,
    description: match.snippet || "Description unavailable right now.",
    imageUrl: "",
    queryText: match.title,
    searchScore: match.searchScore,
    similarityScore: match.similarityScore,
    rankingScore: match.rankingScore * 0.9,
    hydrationError: Boolean(error)
  };
}

function buildCandidateDescription(summary, fallbackSnippet) {
  if (summary && summary.summary) {
    return summary.summary;
  }

  if (fallbackSnippet) {
    return fallbackSnippet;
  }

  return "No description available.";
}

function dedupeCandidates(candidates) {
  const seen = new Set();
  const unique = [];

  candidates.forEach((candidate) => {
    const key = normalizeCacheKey(candidate && candidate.queryText ? candidate.queryText : candidate && candidate.title ? candidate.title : "");

    if (!key || seen.has(key)) {
      return;
    }

    seen.add(key);
    unique.push(candidate);
  });

  return unique;
}

function shouldShowCandidatePicker(query, rankedMatches, candidateCount) {
  if (candidateCount < 2 || rankedMatches.length < 2) {
    return false;
  }

  const normalizedQuery = normalizeCacheKey(query);
  const queryTokenCount = normalizedQuery ? normalizedQuery.split(" ").filter(Boolean).length : 0;
  const topTitle = normalizeCacheKey(rankedMatches[0] && rankedMatches[0].title ? rankedMatches[0].title : "");

  if (queryTokenCount >= 2 && topTitle && topTitle === normalizedQuery) {
    return false;
  }

  const firstScore = Math.max(0.01, Number(rankedMatches[0].rankingScore) || 0.01);
  const secondScore = Math.max(0.01, Number(rankedMatches[1].rankingScore) || 0.01);
  return firstScore / secondScore < CANDIDATE_PICKER_SCORE_RATIO;
}

function stripHtml(value) {
  return String(value || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function scoreTitleSimilarity(query, title) {
  const queryTokens = tokenizeForSimilarity(query);
  const titleTokens = tokenizeForSimilarity(title);

  if (!queryTokens.length || !titleTokens.length) {
    return 0;
  }

  const titleTokenSet = new Set(titleTokens);
  const overlapCount = queryTokens.filter((token) => titleTokenSet.has(token)).length;
  const overlapScore = overlapCount / Math.max(queryTokens.length, titleTokens.length);
  const normalizedQuery = queryTokens.join(" ");
  const normalizedTitle = titleTokens.join(" ");

  if (normalizedTitle === normalizedQuery) {
    return 1;
  }

  if (normalizedTitle.startsWith(normalizedQuery) || normalizedTitle.includes(` ${normalizedQuery}`)) {
    return Math.max(0.85, overlapScore);
  }

  return overlapScore;
}

function tokenizeForSimilarity(value) {
  return normalizeCacheKey(value)
    .replace(/[^\p{L}\p{N}\s-]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
}

async function fetchWikipediaSummary(text) {
  const cacheKey = normalizeCacheKey(text);
  if (summaryCache.has(cacheKey)) {
    return summaryCache.get(cacheKey);
  }

  const url = new URL("https://en.wikipedia.org/w/api.php");
  url.searchParams.set("action", "query");
  url.searchParams.set("generator", "search");
  url.searchParams.set("gsrsearch", text);
  url.searchParams.set("gsrlimit", "1");
  url.searchParams.set("prop", "extracts|pageprops|pageimages");
  url.searchParams.set("exintro", "1");
  url.searchParams.set("explaintext", "1");
  url.searchParams.set("redirects", "1");
  // Ask for original first; fallback to thumbnail if unavailable.
  url.searchParams.set("piprop", "original|thumbnail");
  url.searchParams.set("pithumbsize", "900");
  url.searchParams.set("format", "json");
  url.searchParams.set("origin", "*");

  const response = await fetchWithTimeout(url.toString(), { label: "Wikipedia extract request" });

  if (!response.ok) {
    throw new Error(`Wikipedia extract request failed with status ${response.status}`);
  }

  const data = await response.json();
  const pages = data.query && data.query.pages ? Object.values(data.query.pages) : [];
  const page = pages.find((item) => !item.missing);

  if (!page) {
    summaryCache.set(cacheKey, null);
    return null;
  }

  const summary = buildSummaryFromWikipediaPage(page, text);

  summaryCache.set(cacheKey, summary);
  return summary;
}

async function fetchWikipediaSummaryByWikibaseId(entityId) {
  const normalizedId = String(entityId || "").trim();

  if (!normalizedId) {
    return null;
  }

  const cacheKey = normalizeCacheKey(`wikibase:${normalizedId}`);

  if (summaryCache.has(cacheKey)) {
    return summaryCache.get(cacheKey);
  }

  const entity = await fetchWikidataEntity(normalizedId);
  const title = entity && entity.sitelinks && entity.sitelinks.enwiki ? entity.sitelinks.enwiki.title : "";

  if (!title) {
    summaryCache.set(cacheKey, null);
    return null;
  }

  const summary = await fetchWikipediaSummaryByTitle(title, normalizedId);
  summaryCache.set(cacheKey, summary);
  return summary;
}

async function fetchWikipediaSummaryByTitle(title, preferredWikibaseItemId = "") {
  const cleanTitle = String(title || "").trim();

  if (!cleanTitle) {
    return null;
  }

  const cacheKey = normalizeCacheKey(cleanTitle);

  if (summaryCache.has(cacheKey)) {
    return summaryCache.get(cacheKey);
  }

  const url = new URL("https://en.wikipedia.org/w/api.php");
  url.searchParams.set("action", "query");
  url.searchParams.set("prop", "extracts|pageprops|pageimages");
  url.searchParams.set("exintro", "1");
  url.searchParams.set("explaintext", "1");
  url.searchParams.set("redirects", "1");
  url.searchParams.set("piprop", "original|thumbnail");
  url.searchParams.set("pithumbsize", "900");
  url.searchParams.set("titles", cleanTitle);
  url.searchParams.set("format", "json");
  url.searchParams.set("origin", "*");

  const response = await fetchWithTimeout(url.toString(), { label: "Wikipedia title request" });

  if (!response.ok) {
    throw new Error(`Wikipedia title request failed with status ${response.status}`);
  }

  const data = await response.json();
  const pages = data.query && data.query.pages ? Object.values(data.query.pages) : [];
  const page = pages.find((item) => !item.missing);

  if (!page) {
    summaryCache.set(cacheKey, null);
    return null;
  }

  const summary = buildSummaryFromWikipediaPage(page, cleanTitle, preferredWikibaseItemId);
  summaryCache.set(cacheKey, summary);
  return summary;
}

function buildSummaryFromWikipediaPage(page, fallbackTitle, preferredWikibaseItemId = "") {
  const pageWikibaseId = page && page.pageprops && page.pageprops.wikibase_item ? page.pageprops.wikibase_item : "";

  return {
    title: page && page.title ? page.title : fallbackTitle,
    summary: page && page.extract ? trimSummary(page.extract) : "",
    wikibaseItemId: pageWikibaseId || preferredWikibaseItemId || null,
    imageUrl: resolveWikipediaImage(page)
  };
}

function trimSummary(extract) {
  const cleaned = extract.replace(/\s+/g, " ").trim();
  const sentences = cleaned.match(/[^.!?]+[.!?]+/g) || [];
  return sentences.length ? sentences.join(" ").trim() : cleaned;
}

function resolveWikipediaImage(page) {
  if (page && page.original && typeof page.original.source === "string") {
    return page.original.source;
  }

  if (page && page.thumbnail && typeof page.thumbnail.source === "string") {
    return page.thumbnail.source;
  }

  return "";
}

function buildSummaryViewModel(text, summaryResult) {
  if (summaryResult && summaryResult.summary) {
    return {
      title: summaryResult.title,
      summary: summaryResult.summary
    };
  }

  return {
    title: summaryResult && summaryResult.title ? summaryResult.title : text,
    summary: "No Wikipedia summary found for this selection."
  };
}

async function fetchEntityCardData(text, summaryResult) {
  const base = buildBaseEntityCard(text, summaryResult && summaryResult.imageUrl);

  if (!summaryResult || !summaryResult.wikibaseItemId) {
    return base;
  }

  try {
    const wikidata = await fetchWikidataEntity(summaryResult.wikibaseItemId);

    if (!wikidata) {
      return base;
    }

    const profile = await buildEntityProfile(wikidata);
    const commonsImageUrl = extractCommonsImageUrl(wikidata);
    const summaryImageUrl = summaryResult.imageUrl || "";

    return {
      entityType: profile.label,
      imageUrl: commonsImageUrl || summaryImageUrl,
      fallbackImageUrl: commonsImageUrl && summaryImageUrl ? summaryImageUrl : "",
      fields: await buildEntityFields(text, wikidata, profile)
    };
  } catch (error) {
    console.error("Entity card fetch failed:", error);
    return base;
  }
}

function buildBaseEntityCard(text, imageUrl = "", entityType = ENTITY_TYPE_LABELS.other) {
  return {
    entityType,
    imageUrl,
    fallbackImageUrl: "",
    fields: [
      { label: "Entity query", value: text || FALLBACK_VALUE, tone: "query", sourceUrl: "" }
    ]
  };
}

async function buildEntityProfile(entity) {
  const instanceIds = extractWikibaseIdsFromProperty(entity, "P31", 8);
  const instanceLabels = await fetchWikidataLabels(instanceIds);
  const typeText = instanceIds
    .map((id) => instanceLabels[id] || id)
    .join(" ");
  const kind = classifyEntity(entity, instanceIds, typeText);

  return {
    kind,
    label: ENTITY_TYPE_LABELS[kind] || ENTITY_TYPE_LABELS.other,
    typeText
  };
}

function classifyEntity(entity, instanceIds, typeText) {
  if (instanceIds.includes(HUMAN_QID) || /\bhuman\b/i.test(typeText)) {
    return "person";
  }

  if (isWorkLike(entity, typeText)) {
    return "work";
  }

  if (isOrganizationLike(entity, typeText)) {
    return "organization";
  }

  if (isCountryLike(entity, typeText)) {
    return "country";
  }

  if (isPlaceLike(entity, typeText)) {
    return "place";
  }

  return "other";
}

function isCountryLike(entity, typeText) {
  return CLASSIFIER_PATTERNS.country.test(typeText) || (hasAnyClaim(entity, ["P36"]) && hasAnyClaim(entity, ["P37", "P38"]));
}

function isPlaceLike(entity, typeText) {
  return CLASSIFIER_PATTERNS.place.test(typeText) || (hasAnyClaim(entity, ["P625"]) && hasAnyClaim(entity, ["P17", "P131", "P1082", "P2046"]));
}

function isOrganizationLike(entity, typeText) {
  return CLASSIFIER_PATTERNS.organization.test(typeText) || hasAnyClaim(entity, ["P112", "P127", "P159", "P169", "P355", "P452", "P749"]);
}

function isWorkLike(entity, typeText) {
  return CLASSIFIER_PATTERNS.work.test(typeText) || hasAnyClaim(entity, ["P50", "P57", "P136", "P170", "P364", "P407", "P577"]);
}

function hasAnyClaim(entity, propertyIds) {
  return propertyIds.some((propertyId) => getBestClaims(entity, propertyId).length > 0);
}

async function buildEntityFields(text, entity, profile) {
  const schema = getCardSchema(profile.kind);
  const labelsMap = await fetchLabelsForSchema(entity, schema);
  const fields = [{ label: "Entity query", value: text || FALLBACK_VALUE, tone: "query", sourceUrl: "" }];

  for (const definition of schema) {
    const fieldData = extractFieldData(entity, definition, labelsMap);
    const value = fieldData.value;

    if (value) {
      fields.push({
        label: definition.label,
        value,
        tone: definition.tone || "",
        sourceUrl: fieldData.sourceUrl || ""
      });
    }
  }

  if (fields.length === 1 && profile.label !== ENTITY_TYPE_LABELS.other) {
    fields.push({ label: "Type", value: profile.label, sourceUrl: "" });
  }

  return fields;
}

function getCardSchema(kind) {
  const typeField = { label: "Type", propertyId: "P31", kind: "label", max: 3 };

  const schemas = {
    person: [
      typeField,
      { label: "Born", propertyId: "P569", kind: "date" },
      { label: "Died", propertyId: "P570", kind: "date" },
      { label: "Citizenship", propertyId: "P27", kind: "label", max: 3 },
      { label: "Occupation", propertyId: "P106", kind: "label", max: 3 },
      { label: "Also known as", kind: "aliases" },
      { label: "Residence", propertyId: "P551", kind: "label", max: 3 },
      { label: "Education", propertyId: "P69", kind: "label", max: 3 },
      { label: "Awards", propertyId: "P166", kind: "label", max: 3 },
      { label: "Children", kind: "children", tone: "numeric" },
      { label: "Official website", propertyId: "P856", kind: "url" }
    ],
    country: [
      typeField,
      { label: "Capital", propertyId: "P36", kind: "label", max: 2 },
      { label: "Continent", propertyId: "P30", kind: "label", max: 2 },
      { label: "Official language", propertyId: "P37", kind: "label", max: 4 },
      { label: "Currency", propertyId: "P38", kind: "label", max: 3 },
      { label: "Population", propertyId: "P1082", kind: "quantity", tone: "numeric" },
      { label: "Area", propertyId: "P2046", kind: "quantity", tone: "numeric" },
      { label: "Calling code", propertyId: "P474", kind: "string" },
      { label: "Internet TLD", propertyId: "P78", kind: "string" },
      { label: "Official website", propertyId: "P856", kind: "url" }
    ],
    place: [
      typeField,
      { label: "Country", propertyId: "P17", kind: "label", max: 2 },
      { label: "Located in", propertyId: "P131", kind: "label", max: 3 },
      { label: "Capital of", propertyId: "P1376", kind: "label", max: 3 },
      { label: "Population", propertyId: "P1082", kind: "quantity", tone: "numeric" },
      { label: "Area", propertyId: "P2046", kind: "quantity", tone: "numeric" },
      { label: "Elevation", propertyId: "P2044", kind: "quantity", tone: "numeric" },
      { label: "Coordinates", propertyId: "P625", kind: "coordinate" },
      { label: "Official website", propertyId: "P856", kind: "url" }
    ],
    organization: [
      typeField,
      { label: "Founded", propertyId: "P571", kind: "date" },
      { label: "Founder", propertyId: "P112", kind: "label", max: 3 },
      { label: "Headquarters", propertyId: "P159", kind: "label", max: 3 },
      { label: "Industry", propertyId: "P452", kind: "label", max: 3 },
      { label: "CEO", propertyId: "P169", kind: "label", max: 2 },
      { label: "Parent organization", propertyId: "P749", kind: "label", max: 2 },
      { label: "Subsidiary", propertyId: "P355", kind: "label", max: 3 },
      { label: "Official website", propertyId: "P856", kind: "url" }
    ],
    work: [
      typeField,
      { label: "Creator", propertyId: "P170", kind: "label", max: 3 },
      { label: "Author", propertyId: "P50", kind: "label", max: 3 },
      { label: "Director", propertyId: "P57", kind: "label", max: 3 },
      { label: "Publication date", propertyId: "P577", kind: "date" },
      { label: "Genre", propertyId: "P136", kind: "label", max: 4 },
      { label: "Original language", propertyId: "P364", kind: "label", max: 2 },
      { label: "Country of origin", propertyId: "P495", kind: "label", max: 3 },
      { label: "Publisher", propertyId: "P123", kind: "label", max: 3 },
      { label: "Official website", propertyId: "P856", kind: "url" }
    ],
    other: [
      typeField,
      { label: "Country", propertyId: "P17", kind: "label", max: 2 },
      { label: "Located in", propertyId: "P131", kind: "label", max: 3 },
      { label: "Inception", propertyId: "P571", kind: "date" },
      { label: "Creator", propertyId: "P170", kind: "label", max: 3 },
      { label: "Author", propertyId: "P50", kind: "label", max: 3 },
      { label: "Official website", propertyId: "P856", kind: "url" }
    ]
  };

  return schemas[kind] || schemas.other;
}

async function fetchLabelsForSchema(entity, schema) {
  const ids = [];

  schema.forEach((definition) => {
    if (definition.kind === "label") {
      ids.push(...extractWikibaseIdsFromProperty(entity, definition.propertyId, definition.max || 3));
    }

    if (definition.kind === "quantity") {
      ids.push(...extractUnitIdsFromProperty(entity, definition.propertyId));
    }
  });

  return fetchWikidataLabels(ids);
}

function extractFieldData(entity, definition, labelsMap) {
  switch (definition.kind) {
    case "aliases":
      return { value: extractAliases(entity), sourceUrl: "" };
    case "children":
      return extractChildrenFieldData(entity);
    case "coordinate":
      return extractCoordinateFieldData(entity, definition.propertyId);
    case "date":
      return extractDateFieldData(entity, definition.propertyId);
    case "label":
      return extractLabelFieldData(entity, definition.propertyId, labelsMap, definition.max || 3);
    case "quantity":
      return extractQuantityFieldData(entity, definition.propertyId, labelsMap);
    case "string":
      return extractStringFieldData(entity, definition.propertyId);
    case "url":
      return extractUrlFieldData(entity, definition.propertyId);
    default:
      return { value: "", sourceUrl: "" };
  }
}

function extractDateFieldData(entity, propertyId) {
  const claim = getBestClaims(entity, propertyId)[0];
  const value = extractClaimValue(claim);
  const time = value && typeof value.time === "string" ? value.time : "";

  return {
    value: formatWikiDate(time),
    sourceUrl: buildStatementUrl(entity, claim)
  };
}

function extractLabelFieldData(entity, propertyId, labelsMap, maxItems = 3) {
  const claims = getBestClaims(entity, propertyId).slice(0, maxItems);
  const labels = claims
    .map(extractWikibaseIdFromClaim)
    .filter(Boolean)
    .map((id) => labelsMap[id] || id)
    .filter(Boolean);

  return {
    value: joinUnique(labels),
    sourceUrl: buildStatementUrl(entity, claims[0])
  };
}

function extractQuantityFieldData(entity, propertyId, labelsMap) {
  const claim = getBestClaims(entity, propertyId)[0];
  const value = extractClaimValue(claim);

  if (!value || typeof value.amount !== "string") {
    return { value: "", sourceUrl: "" };
  }

  const amount = formatQuantityAmount(value.amount);
  const unitId = extractUnitId(value.unit);
  const unitLabel = unitId ? labelsMap[unitId] : "";

  return {
    value: unitLabel ? `${amount} ${unitLabel}` : amount,
    sourceUrl: buildStatementUrl(entity, claim)
  };
}

function extractCoordinateFieldData(entity, propertyId) {
  const claim = getBestClaims(entity, propertyId)[0];
  const value = extractClaimValue(claim);

  if (!value || typeof value.latitude !== "number" || typeof value.longitude !== "number") {
    return { value: "", sourceUrl: "" };
  }

  return {
    value: `${formatCoordinate(value.latitude, "N", "S")}, ${formatCoordinate(value.longitude, "E", "W")}`,
    sourceUrl: buildStatementUrl(entity, claim)
  };
}

function extractStringFieldData(entity, propertyId, maxItems = 3) {
  const claims = getBestClaims(entity, propertyId).slice(0, maxItems);
  const values = claims
    .map(extractClaimValue)
    .map(formatPrimitiveClaimValue)
    .filter(Boolean);

  return {
    value: joinUnique(values),
    sourceUrl: buildStatementUrl(entity, claims[0])
  };
}

function extractChildrenFieldData(entity) {
  const countClaim = getBestClaims(entity, "P1971")[0];

  if (countClaim && countClaim.mainsnak && countClaim.mainsnak.datavalue) {
    const amount = countClaim.mainsnak.datavalue.value && countClaim.mainsnak.datavalue.value.amount;

    if (amount) {
      return {
        value: amount.replace("+", ""),
        sourceUrl: buildStatementUrl(entity, countClaim)
      };
    }
  }

  const childClaims = getBestClaims(entity, "P40");

  return {
    value: childClaims.length ? String(childClaims.length) : "",
    sourceUrl: buildStatementUrl(entity, childClaims[0])
  };
}

function extractUrlFieldData(entity, propertyId) {
  const claim = getBestClaims(entity, propertyId)[0];

  if (!claim || !claim.mainsnak || !claim.mainsnak.datavalue) {
    return { value: "", sourceUrl: "" };
  }

  const value = claim.mainsnak.datavalue.value;

  return {
    value: typeof value === "string" ? value : "",
    sourceUrl: buildStatementUrl(entity, claim)
  };
}

function buildStatementUrl(entity, claim) {
  const entityId = entity && typeof entity.id === "string" ? entity.id.trim() : "";
  const claimId = claim && typeof claim.id === "string" ? claim.id.trim() : "";

  if (!entityId || !claimId) {
    return "";
  }

  return `https://www.wikidata.org/wiki/${encodeURIComponent(entityId)}#${encodeURIComponent(claimId)}`;
}

function extractCommonsImageUrl(entity) {
  const claim = getBestClaims(entity, "P18")[0];

  if (!claim || !claim.mainsnak || !claim.mainsnak.datavalue) {
    return "";
  }

  const fileName = claim.mainsnak.datavalue.value;

  if (typeof fileName !== "string" || !fileName.trim()) {
    return "";
  }

  return `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(fileName)}?width=1000`;
}

async function fetchWikidataEntity(entityId) {
  if (wikidataCache.has(entityId)) {
    return wikidataCache.get(entityId);
  }

  const url = `https://www.wikidata.org/wiki/Special:EntityData/${encodeURIComponent(entityId)}.json`;
  const response = await fetchWithTimeout(url, { label: "Wikidata entity request" });

  if (!response.ok) {
    throw new Error(`Wikidata entity request failed with status ${response.status}`);
  }

  const data = await response.json();
  const entity = data.entities && data.entities[entityId] ? data.entities[entityId] : null;
  wikidataCache.set(entityId, entity);
  return entity;
}

async function fetchWikidataLabels(ids) {
  const uniqueIds = Array.from(new Set(ids)).filter(Boolean);

  if (!uniqueIds.length) {
    return {};
  }

  const uncachedIds = uniqueIds.filter((id) => !labelCache.has(id));

  if (uncachedIds.length) {
    const url = new URL("https://www.wikidata.org/w/api.php");
    url.searchParams.set("action", "wbgetentities");
    url.searchParams.set("ids", uncachedIds.join("|"));
    url.searchParams.set("props", "labels");
    url.searchParams.set("languages", "en");
    url.searchParams.set("format", "json");
    url.searchParams.set("origin", "*");

    const response = await fetchWithTimeout(url.toString(), { label: "Wikidata labels request" });

    if (!response.ok) {
      throw new Error(`Wikidata labels request failed with status ${response.status}`);
    }

    const data = await response.json();
    const entities = data.entities || {};

    uncachedIds.forEach((id) => {
      const item = entities[id];
      const label = item && item.labels && item.labels.en ? item.labels.en.value : id;
      labelCache.set(id, label);
    });
  }

  const labels = {};

  uniqueIds.forEach((id) => {
    labels[id] = labelCache.get(id) || id;
  });

  return labels;
}

function extractAliases(entity) {
  const aliases = entity && entity.aliases && entity.aliases.en ? entity.aliases.en : [];

  return joinUnique(aliases
    .slice(0, 3)
    .map((item) => item.value)
    .filter(Boolean));
}

function getClaims(entity, propertyId) {
  return entity && entity.claims && Array.isArray(entity.claims[propertyId]) ? entity.claims[propertyId] : [];
}

function getBestClaims(entity, propertyId) {
  const claims = getClaims(entity, propertyId).filter((claim) => claim.rank !== "deprecated");
  const currentClaims = claims.filter((claim) => !hasEndTimeQualifier(claim));
  const rankedClaims = currentClaims.length ? currentClaims : claims;
  const preferredClaims = rankedClaims.filter((claim) => claim.rank === "preferred");

  return preferredClaims.length ? preferredClaims : rankedClaims;
}

function hasEndTimeQualifier(claim) {
  return Boolean(claim && claim.qualifiers && Array.isArray(claim.qualifiers.P582) && claim.qualifiers.P582.length);
}

function extractWikibaseIdsFromProperty(entity, propertyId, maxItems = 3) {
  return getBestClaims(entity, propertyId)
    .map(extractWikibaseIdFromClaim)
    .filter(Boolean)
    .slice(0, maxItems);
}

function extractWikibaseIdFromClaim(claim) {
  if (!claim || !claim.mainsnak || !claim.mainsnak.datavalue) {
    return "";
  }

  const value = claim.mainsnak.datavalue.value;
  return value && value.id ? value.id : "";
}

function extractUnitIdsFromProperty(entity, propertyId) {
  return getBestClaims(entity, propertyId)
    .map(extractClaimValue)
    .map((value) => extractUnitId(value && value.unit))
    .filter(Boolean)
    .slice(0, 3);
}

function extractUnitId(unit) {
  if (!unit || unit === "1") {
    return "";
  }

  const match = String(unit).match(/\/entity\/(Q\d+)$/);
  return match ? match[1] : "";
}

function extractClaimValue(claim) {
  return claim && claim.mainsnak && claim.mainsnak.datavalue ? claim.mainsnak.datavalue.value : null;
}

function formatPrimitiveClaimValue(value) {
  if (typeof value === "string") {
    return value;
  }

  if (value && typeof value.text === "string") {
    return value.text;
  }

  if (value && typeof value.time === "string") {
    return formatWikiDate(value.time);
  }

  if (value && typeof value.amount === "string") {
    return formatQuantityAmount(value.amount);
  }

  return "";
}

function formatQuantityAmount(amount) {
  const normalized = String(amount || "").replace(/^\+/, "");
  const numeric = Number(normalized);

  if (Number.isNaN(numeric)) {
    return normalized;
  }

  return new Intl.NumberFormat(undefined, {
    maximumFractionDigits: Math.abs(numeric) >= 1000 ? 0 : 2
  }).format(numeric);
}

function formatCoordinate(value, positiveSuffix, negativeSuffix) {
  const suffix = value >= 0 ? positiveSuffix : negativeSuffix;
  const rounded = Math.abs(value).toFixed(4).replace(/\.?0+$/, "");

  return `${rounded} deg ${suffix}`;
}

function joinUnique(values) {
  const seen = new Set();
  const uniqueValues = [];

  values.forEach((value) => {
    const key = String(value).trim().toLowerCase();

    if (!key || seen.has(key)) {
      return;
    }

    seen.add(key);
    uniqueValues.push(value);
  });

  return uniqueValues.join(", ");
}

function formatWikiDate(time) {
  if (!time || typeof time !== "string") {
    return "";
  }

  const normalized = time.replace(/^\+/, "").replace("T00:00:00Z", "");
  const [year, month, day] = normalized.split("-");

  if (!year) {
    return "";
  }

  if (month === "00" || day === "00") {
    return year;
  }

  const date = new Date(`${year}-${month}-${day}`);

  if (Number.isNaN(date.getTime())) {
    return year;
  }

  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric"
  }).format(date);
}

async function fetchNegativeNews(text, filtersInput) {
  const filters = normalizeNewsFilters(filtersInput);
  const providers = getConfiguredNewsProviders();

  if (!providers.length) {
    const error = new Error("No GNews or NewsAPI key is configured in config.js.");
    error.code = "NO_NEWS_API_KEY";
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
  url.searchParams.set("q", buildNegativeNewsQuery(text));
  url.searchParams.set("lang", "en");
  url.searchParams.set("max", "8");
  url.searchParams.set("from", buildIsoFromDate(filters.days));
  url.searchParams.set("apikey", getConfigValue("GNEWS_API_KEY"));

  const response = await fetchWithTimeout(url.toString(), { label: "GNews request" });

  if (!response.ok) {
    throw new Error(`GNews request failed with status ${response.status}`);
  }

  const data = await response.json();
  const articles = Array.isArray(data.articles) ? data.articles : [];

  const normalized = articles
    .map((article) => ({
      title: article.title,
      url: article.url,
      source: article.source && article.source.name,
      publishedAt: article.publishedAt
    }))
    .filter(isValidArticle);

  return applyQualityFilter(normalized, filters).slice(0, 5);
}

async function fetchFromNewsApi(text, filters) {
  const url = new URL("https://newsapi.org/v2/everything");
  url.searchParams.set("q", buildNegativeNewsQuery(text));
  url.searchParams.set("language", "en");
  url.searchParams.set("pageSize", "8");
  url.searchParams.set("sortBy", "relevancy");
  url.searchParams.set("from", buildIsoFromDate(filters.days));
  if (filters.highQuality) {
    url.searchParams.set("domains", TRUSTED_NEWS_DOMAINS.join(","));
  }
  url.searchParams.set("apiKey", getConfigValue("NEWS_API_KEY"));

  const response = await fetchWithTimeout(url.toString(), { label: "NewsAPI request" });

  if (!response.ok) {
    throw new Error(`NewsAPI request failed with status ${response.status}`);
  }

  const data = await response.json();

  if (data.status === "error") {
    throw new Error(data.message || "NewsAPI returned an error.");
  }

  const articles = Array.isArray(data.articles) ? data.articles : [];

  const normalized = articles
    .map((article) => ({
      title: article.title,
      url: article.url,
      source: article.source && article.source.name,
      publishedAt: article.publishedAt
    }))
    .filter(isValidArticle);

  return applyQualityFilter(normalized, filters).slice(0, 5);
}

function getConfiguredNewsProviders() {
  const providers = [];

  if (isConfiguredApiKey(getConfigValue("GNEWS_API_KEY"))) {
    providers.push({ name: "GNews", fetch: fetchFromGNews });
  }

  if (isConfiguredApiKey(getConfigValue("NEWS_API_KEY"))) {
    providers.push({ name: "NewsAPI", fetch: fetchFromNewsApi });
  }

  return providers;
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

function getConfigValue(key) {
  return globalThis.CONFIG && typeof globalThis.CONFIG[key] === "string" ? globalThis.CONFIG[key].trim() : "";
}

function isConfiguredApiKey(value) {
  return Boolean(value && !value.startsWith("YOUR_") && value !== "PASTE_KEY_HERE");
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

function isDebugEnabled() {
  return globalThis.CONFIG && globalThis.CONFIG.DEBUG === true;
}

function debugLog(...args) {
  if (isDebugEnabled()) {
    console.debug("[Smart Right-Click]", ...args);
  }
}

function createBoundedCache(name, options) {
  const store = new Map();
  const maxSize = Math.max(1, Number(options && options.maxSize) || 100);
  const ttlMs = Math.max(1, Number(options && options.ttlMs) || 60 * 60 * 1000);

  function getFreshEntry(key) {
    if (!store.has(key)) {
      debugLog(`${name} miss`, key);
      return null;
    }

    const entry = store.get(key);

    if (Date.now() - entry.createdAt > ttlMs) {
      store.delete(key);
      debugLog(`${name} expired`, key);
      return null;
    }

    entry.lastAccessedAt = Date.now();
    store.delete(key);
    store.set(key, entry);
    debugLog(`${name} hit`, key);
    return entry;
  }

  function evictOverflow() {
    while (store.size > maxSize) {
      const oldestKey = store.keys().next().value;
      store.delete(oldestKey);
      debugLog(`${name} evicted`, oldestKey);
    }
  }

  return {
    has(key) {
      return Boolean(getFreshEntry(key));
    },
    get(key) {
      const entry = getFreshEntry(key);
      return entry ? entry.value : undefined;
    },
    set(key, value) {
      const timestamp = Date.now();
      store.delete(key);
      store.set(key, {
        value,
        createdAt: timestamp,
        lastAccessedAt: timestamp
      });
      evictOverflow();
      return this;
    },
    size() {
      return store.size;
    }
  };
}

function buildNegativeNewsQuery(text) {
  const cleanText = String(text || "").replace(/["\r\n]/g, " ").replace(/\s+/g, " ").trim();
  return `"${cleanText}" AND (controversy OR scandal OR lawsuit)`;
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

function getNewsErrorMessage(error) {
  if (error && error.code === "NO_NEWS_API_KEY") {
    return "Unable to fetch news right now. Add a GNews or NewsAPI key in config.js.";
  }

  if (error && (error.code === "NEWS_TIMEOUT" || error.code === "REQUEST_TIMEOUT")) {
    return "News providers took too long to respond. Please retry in a moment.";
  }

  return "Unable to fetch news right now.";
}

function getEntityErrorMessage(error) {
  if (error && error.code === "REQUEST_TIMEOUT") {
    return "Wikipedia or Wikidata took too long to respond. Please retry in a moment.";
  }

  return "Unable to fetch summary right now.";
}

function getCandidateErrorMessage(error) {
  if (error && error.code === "REQUEST_TIMEOUT") {
    return "Candidate search took too long to respond.";
  }

  return "Unable to search candidates right now.";
}

function normalizeCacheKey(value) {
  return String(value || "").replace(/\s+/g, " ").trim().toLowerCase();
}
