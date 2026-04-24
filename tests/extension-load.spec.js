const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { chromium, test, expect } = require("@playwright/test");

const extensionRoot = path.resolve(__dirname, "..");

test.skip(process.env.RUN_EXTENSION_LOAD_TESTS !== "1", "Set RUN_EXTENSION_LOAD_TESTS=1 to run real extension-load tests.");

test("loads the unpacked MV3 extension and injects overlay assets on a permitted local page", async () => {
  const server = await startFixtureServer();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "srcbe-extension-"));
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    args: [
      `--disable-extensions-except=${extensionRoot}`,
      `--load-extension=${extensionRoot}`
    ]
  });

  try {
    const serviceWorker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
    const extensionId = new URL(serviceWorker.url()).host;
    expect(extensionId).toBeTruthy();

    const page = await context.newPage();
    await page.goto(server.url);

    await serviceWorker.evaluate(async ({ tabUrl }) => {
      const tabs = await chrome.tabs.query({ url: tabUrl });
      const tab = tabs[0];

      await chrome.scripting.insertCSS({
        target: { tabId: tab.id },
        files: ["overlay.css"]
      });
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ["contentScript.js"]
      });
      await chrome.tabs.sendMessage(tab.id, {
        type: "SMART_RIGHT_CLICK_SHOW_OVERLAY",
        payload: {
          id: "extension-load-test",
          text: "OpenAI",
          action: "analyze-selection",
          entityType: "Other",
          createdAt: Date.now()
        }
      });
    }, { tabUrl: server.url });

    await expect(page.locator("#smart-right-click-overlay-root")).toBeVisible();
    await expect(page.locator("#srcbe-query")).toHaveText("OpenAI");
  } finally {
    await context.close();
    await server.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

function startFixtureServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end("<!doctype html><html><body><main><h1>Fixture page</h1><p>OpenAI</p></main></body></html>");
    });

    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        url: `http://127.0.0.1:${address.port}/`,
        close: () => new Promise((closeResolve) => server.close(closeResolve))
      });
    });
  });
}
