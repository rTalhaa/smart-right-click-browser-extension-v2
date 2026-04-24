"use strict";

const DEFAULT_SETTINGS = {
  newsProxyUrl: "http://localhost:8787/scan-news",
  enableNewsScan: true,
  enableHistory: false,
  debug: false
};

const elements = {
  newsProxyUrl: document.querySelector("#news-proxy-url"),
  enableNewsScan: document.querySelector("#enable-news-scan"),
  enableHistory: document.querySelector("#enable-history"),
  debug: document.querySelector("#debug"),
  saveSettings: document.querySelector("#save-settings"),
  testProxy: document.querySelector("#test-proxy"),
  clearHistory: document.querySelector("#clear-history"),
  status: document.querySelector("#settings-status")
};

initOptions();

async function initOptions() {
  const settings = await loadSettings();
  elements.newsProxyUrl.value = settings.newsProxyUrl;
  elements.enableNewsScan.checked = settings.enableNewsScan;
  elements.enableHistory.checked = settings.enableHistory;
  elements.debug.checked = settings.debug;

  elements.saveSettings.addEventListener("click", saveSettings);
  elements.testProxy.addEventListener("click", testProxy);
  elements.clearHistory.addEventListener("click", clearHistory);
}

async function loadSettings() {
  if (!chrome.storage || !chrome.storage.sync) {
    return DEFAULT_SETTINGS;
  }

  return chrome.storage.sync.get(DEFAULT_SETTINGS);
}

async function saveSettings() {
  const settings = {
    newsProxyUrl: normalizeUrl(elements.newsProxyUrl.value) || DEFAULT_SETTINGS.newsProxyUrl,
    enableNewsScan: elements.enableNewsScan.checked,
    enableHistory: elements.enableHistory.checked,
    debug: elements.debug.checked
  };

  await chrome.storage.sync.set(settings);
  elements.newsProxyUrl.value = settings.newsProxyUrl;
  setStatus("Settings saved.");
}

async function clearHistory() {
  await chrome.storage.local.remove("analysisHistory");
  setStatus("Local history cleared.");
}

async function testProxy() {
  const proxyUrl = normalizeUrl(elements.newsProxyUrl.value);

  if (!proxyUrl) {
    setStatus("Enter a valid http or https proxy URL.");
    return;
  }

  const healthUrl = new URL(proxyUrl);
  healthUrl.pathname = "/health";
  healthUrl.search = "";

  try {
    elements.testProxy.disabled = true;
    setStatus("Testing proxy...");
    const response = await fetch(healthUrl.toString());

    if (!response.ok) {
      throw new Error(`Proxy returned ${response.status}.`);
    }

    const data = await response.json();
    const providers = Array.isArray(data.providers) && data.providers.length ? data.providers.join(" + ") : "no providers configured";
    setStatus(`Proxy reachable: ${providers}.`);
  } catch (error) {
    setStatus(`Proxy test failed: ${error.message}`);
  } finally {
    elements.testProxy.disabled = false;
  }
}

function normalizeUrl(value) {
  try {
    const url = new URL(String(value || "").trim());

    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return "";
    }

    return url.toString();
  } catch (_error) {
    return "";
  }
}

function setStatus(message) {
  elements.status.textContent = message;
}
