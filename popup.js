"use strict";

const DEFAULT_SETTINGS = {
  newsProxyUrl: "http://localhost:8787/scan-news",
  enableNewsScan: true,
  debug: false
};

document.querySelector("#open-options").addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});

chrome.storage.sync.get(DEFAULT_SETTINGS).then((settings) => {
  const status = document.querySelector("#proxy-status");

  if (!settings.enableNewsScan) {
    status.textContent = "Coverage scanning is disabled.";
    return;
  }

  status.textContent = settings.newsProxyUrl
    ? "Coverage scanning is configured through a backend proxy."
    : "Coverage scanning needs a backend proxy URL.";
});
