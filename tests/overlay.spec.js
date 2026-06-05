const fs = require("fs");
const path = require("path");
const { test, expect } = require("@playwright/test");

const rootDir = path.resolve(__dirname, "..");
const contentScriptPath = path.join(rootDir, "contentScript.js");
const overlayCssPath = path.join(rootDir, "overlay.css");
const overlayCssText = fs.readFileSync(overlayCssPath, "utf8");

async function bootOverlayHarness(page, responses, options = {}) {
  await page.setContent(`
    ${options.hostileCss ? `
      <style>
        * { all: unset !important; }
        div, section, article, aside, main, header, button, a, p, h1, h2, span {
          display: none !important;
          position: static !important;
          z-index: 1 !important;
          color: transparent !important;
          font-size: 1px !important;
        }
        #smart-right-click-overlay-root {
          display: none !important;
          opacity: 0 !important;
          pointer-events: none !important;
        }
      </style>
    ` : ""}
    <main>
      <button id="before-overlay">Before overlay</button>
      <p>Local test page for Smart Right-Click overlay.</p>
    </main>
  `);
  await page.evaluate(() => {
    window.__srcbeRuntimeListeners = [];
    window.__srcbeMessages = [];
    window.__srcbeResponses = {};
    window.__srcbeOverlayCss = "";
    window.chrome = {
      runtime: {
        onMessage: {
          addListener(listener) {
            window.__srcbeRuntimeListeners.push(listener);
          }
        },
        sendMessage(message, callback) {
          window.__srcbeMessages.push(message);
          const responseConfig = window.__srcbeResponses[message.type];
          const response = typeof responseConfig === "function"
            ? responseConfig(message)
            : responseConfig;
          const delay = response && response.__delay ? response.__delay : 0;

          window.setTimeout(() => {
            callback(response || { ok: false, error: "Unhandled test message." });
          }, delay);
        },
        lastError: null
      }
    };
  });
  await page.evaluate((nextResponses) => {
    window.__srcbeResponses = nextResponses;
  }, responses);
  await page.evaluate((cssText) => {
    window.__srcbeOverlayCss = cssText;
  }, overlayCssText);
  await page.addScriptTag({ path: contentScriptPath });
}

async function showOverlay(page, text = "Apple") {
  await page.evaluate((payloadText) => {
    const payload = {
      id: "test-request",
      text: payloadText,
      action: "analyze-selection",
      entityType: "Other",
      createdAt: Date.now()
    };

    window.__srcbeRuntimeListeners.forEach((listener) => {
      listener({ type: "SMART_RIGHT_CLICK_SHOW_OVERLAY", payload });
    });
  }, text);
  await expect(page.locator("#smart-right-click-overlay-root")).toBeVisible();
}

const entityResponse = (title) => ({
  ok: true,
  data: {
    summary: {
      title,
      summary: `${title} summary`,
      wikibaseItemId: "Q1",
      imageUrl: ""
    },
    card: {
      imageUrl: "",
      fallbackImageUrl: "",
      fields: [
        { label: "Entity query", value: title, tone: "query", sourceUrl: "" }
      ]
    }
  }
});

test("shows the candidate picker for ambiguous selections and resolves the chosen candidate", async ({ page }) => {
  await bootOverlayHarness(page, {
    SMART_RIGHT_CLICK_SEARCH_CANDIDATES: {
      ok: true,
      data: {
        shouldShowPicker: true,
        candidates: [
          { id: "Q312", title: "Apple Inc.", description: "Technology company", queryText: "Apple Inc." },
          { id: "Q89", title: "Apple", description: "Fruit", queryText: "Apple" }
        ]
      }
    },
    SMART_RIGHT_CLICK_GET_ENTITY: entityResponse("Apple Inc.")
  });

  await showOverlay(page, "Apple");

  await expect(page.getByRole("listbox", { name: "Entity candidate options" })).toBeVisible();
  await expect(page.getByRole("option", { name: /Apple Inc/ })).toHaveAttribute("aria-selected", "true");

  await page.keyboard.press("Enter");

  await expect(page.locator("#srcbe-description-title")).toHaveText("Apple Inc.");
  await expect(page.locator("#srcbe-candidate-panel")).toHaveClass(/srcbe-candidate-panel-hidden/);
  const entityMessages = await page.evaluate(() => window.__srcbeMessages.filter((message) => message.type === "SMART_RIGHT_CLICK_GET_ENTITY"));
  expect(entityMessages[0].candidate).toEqual({ wikibaseItemId: "Q312", queryText: "Apple Inc." });
});

test("skips the picker for unambiguous selections", async ({ page }) => {
  await bootOverlayHarness(page, {
    SMART_RIGHT_CLICK_SEARCH_CANDIDATES: {
      ok: true,
      data: {
        shouldShowPicker: false,
        candidates: [{ id: "Q1035", title: "Cristiano Ronaldo", description: "Footballer", queryText: "Cristiano Ronaldo" }]
      }
    },
    SMART_RIGHT_CLICK_GET_ENTITY: entityResponse("Cristiano Ronaldo")
  });

  await showOverlay(page, "Cristiano Ronaldo");

  await expect(page.locator("#srcbe-candidate-panel")).toHaveClass(/srcbe-candidate-panel-hidden/);
  await expect(page.locator("#srcbe-description-title")).toHaveText("Cristiano Ronaldo");
});

test("renders news loading, success, empty, error, and retry states", async ({ page }) => {
  await bootOverlayHarness(page, {
    SMART_RIGHT_CLICK_SEARCH_CANDIDATES: { ok: true, data: { shouldShowPicker: false, candidates: [] } },
    SMART_RIGHT_CLICK_GET_ENTITY: entityResponse("OpenAI"),
    SMART_RIGHT_CLICK_SCAN_NEWS: {
      ok: true,
      __delay: 1000,
      data: {
        articles: [
          {
            title: "OpenAI lawsuit update",
            url: "https://example.com/openai-lawsuit",
            source: "Example News",
            publishedAt: "2026-04-20T12:00:00Z",
            providers: ["GNews", "NewsAPI"],
            isTrustedSource: true
          }
        ],
        providersUsed: ["GNews"],
        providerErrors: [],
        filters: { timeRange: "7d", highQuality: false }
      }
    }
  });

  await showOverlay(page, "OpenAI");
  await expect(page.locator("#srcbe-description-title")).toHaveText("OpenAI");

  await page.locator("#srcbe-scan-button").click();
  await expect(page.locator("#srcbe-news-status")).toContainText("Scanning coverage signals");
  await expect(page.locator("#srcbe-news-list .srcbe-article")).toHaveCount(1);
  await expect(page.locator("#srcbe-news-status")).toContainText("Fetched via GNews API");
  await expect(page.locator("#srcbe-close-drawer")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.locator("#srcbe-news-list a")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.locator("#srcbe-close-drawer")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(page.locator("#srcbe-news-list a")).toBeFocused();
  await expect(page.locator(".srcbe-badge", { hasText: "Provider overlap" })).toBeVisible();
  await expect(page.locator(".srcbe-badge", { hasText: "Trusted source" })).toBeVisible();
  await page.locator("#srcbe-close-drawer").click();

  await page.evaluate(() => {
    window.__srcbeResponses.SMART_RIGHT_CLICK_SCAN_NEWS = {
      ok: true,
      data: {
        articles: [],
        providersUsed: ["GNews"],
        providerErrors: [],
        filters: { timeRange: "7d", highQuality: false }
      }
    };
  });
  await page.locator("#srcbe-rescan-news").click();
  await expect(page.locator("#srcbe-news-status")).toContainText("No coverage signal matches found");
  await page.locator("#srcbe-close-drawer").click();

  await page.evaluate(() => {
    window.__srcbeResponses.SMART_RIGHT_CLICK_SCAN_NEWS = { ok: false, error: "Coverage providers took too long to respond. Please retry in a moment." };
  });
  await page.locator("#srcbe-rescan-news").click();
  await expect(page.locator("#srcbe-news-status")).toContainText("Coverage providers took too long");
  await expect(page.locator("#srcbe-retry-news")).toBeVisible();

  await page.evaluate(() => {
    window.__srcbeResponses.SMART_RIGHT_CLICK_SCAN_NEWS = {
      ok: true,
      data: {
        articles: [
          {
            title: "OpenAI investigation update",
            url: "https://example.com/openai-investigation",
            source: "Example News",
            publishedAt: "2026-04-21T12:00:00Z",
            providers: ["NewsAPI"]
          }
        ],
        providersUsed: ["NewsAPI"],
        providerErrors: [],
        filters: { timeRange: "7d", highQuality: false }
      }
    };
  });
  await page.locator("#srcbe-retry-news").click();
  await expect(page.locator("#srcbe-news-status")).toContainText("Fetched via NewsAPI API");
  await expect(page.locator("#srcbe-news-list .srcbe-article")).toHaveCount(1);
});

test("keeps the overlay usable inside Shadow DOM on hostile host pages", async ({ page }) => {
  await bootOverlayHarness(page, {
    SMART_RIGHT_CLICK_SEARCH_CANDIDATES: { ok: true, data: { shouldShowPicker: false, candidates: [] } },
    SMART_RIGHT_CLICK_GET_ENTITY: entityResponse("OpenAI")
  }, { hostileCss: true });

  await showOverlay(page, "OpenAI");

  const hostState = await page.locator("#smart-right-click-overlay-root").evaluate((host) => ({
    hasShadowRoot: Boolean(host.shadowRoot),
    display: getComputedStyle(host).display,
    position: getComputedStyle(host).position,
    zIndex: getComputedStyle(host).zIndex
  }));

  expect(hostState).toEqual({
    hasShadowRoot: true,
    display: "block",
    position: "fixed",
    zIndex: "2147483647"
  });
  await expect(page.locator("#srcbe-description-title")).toHaveText("OpenAI");
  await expect(page.locator("#srcbe-scan-button")).toBeVisible();
});
