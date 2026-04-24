"use strict";

/*
  Copy this file to config.js for local testing.
  Keep config.js out of git because browser extension API keys are client-visible.
*/

const CONFIG = {
  NEWS_PROXY_URL: "http://localhost:8787/scan-news",
  DEBUG: false
};

globalThis.CONFIG = CONFIG;
