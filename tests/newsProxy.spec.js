const { test, expect } = require("@playwright/test");
const {
  buildGNewsQuery,
  buildNewsApiQuery,
  canonicalizeArticleUrl,
  mergeArticlesWithProviderAttribution,
  normalizeNewsFilters
} = require("../server/newsProxy");

test("builds provider-specific coverage queries", () => {
  expect(buildGNewsQuery('OpenAI "GPT"\n')).toBe('"OpenAI GPT" (controversy OR scandal OR lawsuit)');
  expect(buildNewsApiQuery('OpenAI "GPT"\n')).toBe('"OpenAI GPT" AND (controversy OR scandal OR lawsuit)');
});

test("normalizes coverage filters with safe defaults", () => {
  expect(normalizeNewsFilters({ timeRange: "24h", highQuality: true })).toEqual({
    timeRange: "24h",
    days: 1,
    highQuality: true
  });
  expect(normalizeNewsFilters({ timeRange: "invalid" })).toEqual({
    timeRange: "7d",
    days: 7,
    highQuality: false
  });
});

test("canonicalizes URLs and merges cross-provider duplicates", () => {
  const merged = mergeArticlesWithProviderAttribution([
    {
      name: "GNews",
      articles: [
        {
          title: "OpenAI lawsuit update",
          url: "https://www.example.com/story?utm_source=x&id=123#section",
          source: "Example",
          publishedAt: "2026-04-20T12:00:00Z"
        }
      ]
    },
    {
      name: "NewsAPI",
      articles: [
        {
          title: "OpenAI lawsuit update",
          url: "https://example.com/story?id=123&utm_campaign=y",
          source: "Example",
          publishedAt: "2026-04-20T12:00:00Z"
        }
      ]
    }
  ]);

  expect(canonicalizeArticleUrl("https://www.example.com/story?utm_source=x&id=123#section")).toBe("https://example.com/story?id=123");
  expect(merged).toHaveLength(1);
  expect(merged[0].providers).toEqual(["GNews", "NewsAPI"]);
});
