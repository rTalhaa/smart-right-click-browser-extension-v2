const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { test, expect } = require("@playwright/test");

const rootDir = path.resolve(__dirname, "..");
const backgroundPath = path.join(rootDir, "background.js");

function loadBackgroundHarness(options = {}) {
  const code = fs.readFileSync(backgroundPath, "utf8");
  const calls = {
    insertCSS: [],
    executeScript: [],
    sendMessage: [],
    warnings: []
  };
  let contextMenuClickListener = null;

  const sandbox = {
    console: {
      log() {},
      debug() {},
      warn(...args) {
        calls.warnings.push(args);
      },
      error() {}
    },
    importScripts() {},
    setTimeout,
    clearTimeout,
    URL,
    AbortController,
    fetch: options.fetch || fetch,
    globalThis: null,
    chrome: {
      runtime: {
        onInstalled: { addListener() {} },
        onMessage: { addListener() {} }
      },
      storage: options.storage,
      contextMenus: {
        removeAll(callback) {
          if (callback) {
            callback();
          }
        },
        create() {},
        onClicked: {
          addListener(listener) {
            contextMenuClickListener = listener;
          }
        }
      },
      scripting: {
        async insertCSS(options) {
          calls.insertCSS.push(options);
        },
        async executeScript(options) {
          calls.executeScript.push(options);
        }
      },
      tabs: {
        async sendMessage(tabId, payload) {
          calls.sendMessage.push({ tabId, payload });
        }
      }
    }
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox, { filename: backgroundPath });

  return {
    calls,
    clickContextMenu(info, tab) {
      contextMenuClickListener(info, tab);
    },
    sandbox
  };
}

test("dedupes concurrent summary requests before cache population", async () => {
  let fetchCount = 0;
  const harness = loadBackgroundHarness({
    fetch: async () => {
      fetchCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));

      return {
        ok: true,
        async json() {
          return {
            query: {
              pages: {
                "1": {
                  title: "OpenAI",
                  extract: "OpenAI is an artificial intelligence research organization.",
                  pageprops: { wikibase_item: "Q21708200" }
                }
              }
            }
          };
        }
      };
    }
  });

  const [first, second] = await Promise.all([
    harness.sandbox.fetchWikipediaSummary("OpenAI"),
    harness.sandbox.fetchWikipediaSummary("OpenAI")
  ]);

  expect(first.title).toBe("OpenAI");
  expect(second.title).toBe("OpenAI");
  expect(fetchCount).toBe(1);
});

test("hydrates Wikidata entities from session storage before network", async () => {
  let fetchCount = 0;
  const sessionStore = {
    "srcbe:wikidataEntity:q42": {
      value: { id: "Q42", labels: { en: { value: "Douglas Adams" } } },
      createdAt: Date.now()
    }
  };
  const harness = loadBackgroundHarness({
    fetch: async () => {
      fetchCount += 1;
      throw new Error("Network should not be used for warm session cache.");
    },
    storage: {
      session: {
        async get(key) {
          return { [key]: sessionStore[key] };
        },
        async set(values) {
          Object.assign(sessionStore, values);
        },
        async remove(key) {
          delete sessionStore[key];
        }
      }
    }
  });

  const entity = await harness.sandbox.fetchWikidataEntity("Q42");

  expect(entity.id).toBe("Q42");
  expect(fetchCount).toBe(0);
});

test("skips protected browser pages without injecting overlay assets", async () => {
  const harness = loadBackgroundHarness();

  harness.clickContextMenu(
    { menuItemId: "analyze-selection", selectionText: "Apple" },
    { id: 7, url: "chrome://extensions" }
  );

  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(harness.calls.insertCSS).toEqual([]);
  expect(harness.calls.executeScript).toEqual([]);
  expect(harness.calls.sendMessage).toEqual([]);
  expect(harness.calls.warnings[0][0]).toContain("Overlay injection skipped");
});

test("injects the overlay content script on normal http pages", async () => {
  const harness = loadBackgroundHarness();

  harness.clickContextMenu(
    { menuItemId: "analyze-selection", selectionText: "OpenAI" },
    { id: 8, url: "https://example.com/article" }
  );

  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(harness.calls.insertCSS).toEqual([]);
  expect(harness.calls.executeScript).toHaveLength(1);
  expect(harness.calls.sendMessage).toHaveLength(1);
  expect(harness.calls.sendMessage[0].payload.type).toBe("SMART_RIGHT_CLICK_SHOW_OVERLAY");
  expect(harness.calls.sendMessage[0].payload.payload.text).toBe("OpenAI");
});
