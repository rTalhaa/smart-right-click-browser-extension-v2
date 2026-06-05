"use strict";

/*
  contentScript.js
  ----------------
  Injected on demand after the user clicks "Analyze Selection".

  This script only owns the same-page overlay UI. It does not call external APIs
  directly; instead it asks background.js for summary/card/news data through
  chrome.runtime messaging.
*/

(() => {
  if (window.__smartRightClickOverlayReady) {
    return;
  }

  window.__smartRightClickOverlayReady = true;

  const ROOT_ID = "smart-right-click-overlay-root";
  const NO_SUMMARY_MESSAGE = "No Wikipedia summary found for this selection.";
  let overlayCssPromise = null;
  const elements = {};
  let currentPayload = null;
  let latestEntityQueryText = "";
  let latestEntityCandidate = null;
  let candidateList = [];
  let isPickerOpen = false;
  let activeCandidateIndex = 0;
  let selectedCandidate = null;
  let latestCandidateRequestToken = 0;
  let latestEntityRequestToken = 0;
  let latestNewsRequestToken = 0;
  let latestSummaryData = null;
  let latestCardFields = [];
  let latestCoverageArticles = [];
  let previouslyFocusedElement = null;
  let drawerReturnFocusElement = null;
  const newsFilters = {
    timeRange: "7d",
    highQuality: false
  };

  chrome.runtime.onMessage.addListener((message) => {
    if (!message || message.type !== "SMART_RIGHT_CLICK_SHOW_OVERLAY") {
      return;
    }

    currentPayload = message.payload;
    renderOverlay(currentPayload);
  });

  function renderOverlay(payload) {
    previouslyFocusedElement = getDeepActiveElement() instanceof HTMLElement ? getDeepActiveElement() : null;
    removeExistingOverlay();
    resetCandidateState();
    latestSummaryData = null;
    latestCardFields = [];
    latestCoverageArticles = [];
    latestEntityQueryText = payload && payload.text ? payload.text : "";
    latestEntityCandidate = null;

    const root = document.createElement("div");
    root.id = ROOT_ID;
    applyHostIsolationStyles(root);

    const shadowRoot = root.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    const template = document.createElement("template");

    template.innerHTML = buildOverlayMarkup(payload);
    shadowRoot.append(style, template.content);
    document.documentElement.append(root);
    applyShadowOverlayStyles(style);

    cacheElements(root, shadowRoot);
    wireEvents(shadowRoot);
    applyQueryTheme(payload.text);

    requestAnimationFrame(() => {
      root.classList.add("srcbe-is-visible");
      focusInitialOverlayControl();
    });

    startCandidateDiscovery(payload.text)
      .then((isAwaitingSelection) => {
        if (!isAwaitingSelection) {
          loadEntityDetails(payload.text);
        }
      })
      .catch(() => {
        loadEntityDetails(payload.text);
      });
  }

  function resetCandidateState() {
    candidateList = [];
    isPickerOpen = false;
    activeCandidateIndex = 0;
    selectedCandidate = null;
    latestCandidateRequestToken = 0;
    latestEntityRequestToken = 0;
    latestNewsRequestToken = 0;
  }

  function buildOverlayMarkup(payload) {
    const text = escapeHtml(payload.text || "-");

    return `
      <div class="srcbe-backdrop" data-close-overlay></div>
      <section class="srcbe-shell" role="dialog" aria-modal="true" aria-labelledby="srcbe-query" aria-describedby="srcbe-status" tabindex="-1">
        <div class="srcbe-ambient" aria-hidden="true">
          <span class="srcbe-orb srcbe-orb-a"></span>
          <span class="srcbe-orb srcbe-orb-b"></span>
        </div>

        <header class="srcbe-header">
          <div class="srcbe-query-plate">
            <h1 id="srcbe-query">${text}</h1>
          </div>
          <button id="srcbe-close-overlay" class="srcbe-icon-button" type="button" aria-label="Close overlay" data-close-overlay>&times;</button>
        </header>

        <section id="srcbe-candidate-panel" class="srcbe-candidate-panel srcbe-candidate-panel-hidden" aria-label="Entity suggestions">
          <p class="srcbe-kicker">Possible Matches</p>
          <div id="srcbe-candidate-list" class="srcbe-candidate-list" role="listbox" aria-label="Entity candidate options" aria-activedescendant="" aria-expanded="false"></div>
        </section>

        <div class="srcbe-status srcbe-status-hidden" id="srcbe-status" role="status" aria-live="polite" aria-atomic="true">
          <span></span>
          <p>Gathering summary and entity details...</p>
          <button id="srcbe-retry-entity" class="srcbe-inline-retry srcbe-inline-retry-hidden" type="button">Retry</button>
        </div>

        <div class="srcbe-layout">
          <aside class="srcbe-left">
            <article class="srcbe-card srcbe-card-data">
              <div class="srcbe-card-head">
                <h2>Data Card</h2>
                <span class="srcbe-chip">Wikipedia + Wikidata</span>
              </div>
              <div class="srcbe-image-frame">
                <img id="srcbe-card-image" alt="Selected entity image" hidden>
                <div id="srcbe-image-fallback"> </div>
              </div>
              <div class="srcbe-table-wrap">
                <table class="srcbe-table">
                  <colgroup>
                    <col class="srcbe-col-field">
                    <col class="srcbe-col-value">
                  </colgroup>
                  <thead>
                    <tr>
                      <th scope="col">Field</th>
                      <th scope="col">Value</th>
                    </tr>
                  </thead>
                  <tbody id="srcbe-data-body">
                    <tr>
                      <td>Entity query</td>
                      <td>${text}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </article>

            <article class="srcbe-card srcbe-news-card">
              <div class="srcbe-card-head">
                <h2>Coverage Signals</h2>
                <span id="srcbe-result-count" class="srcbe-result-count" hidden></span>
              </div>
              <div class="srcbe-news-filters" role="group" aria-label="Coverage scanner filters">
                <div class="srcbe-time-range" role="group" aria-label="Time range">
                  <button type="button" class="srcbe-range-button" data-range="24h">24h</button>
                  <button type="button" class="srcbe-range-button srcbe-range-button-active" data-range="7d">7d</button>
                  <button type="button" class="srcbe-range-button" data-range="30d">30d</button>
                </div>
                <label class="srcbe-quality-toggle">
                  <input id="srcbe-quality-toggle" type="checkbox">
                  <span>Trusted Sources</span>
                </label>
              </div>
              <p id="srcbe-news-filters-active" class="srcbe-news-filters-active"></p>
              <p id="srcbe-news-status" role="status" aria-live="polite" aria-atomic="true">Scan runs only when triggered.</p>
              <button id="srcbe-retry-news" class="srcbe-inline-retry srcbe-inline-retry-hidden" type="button">Retry Coverage Scan</button>
              <button id="srcbe-scan-button" class="srcbe-scan-button" type="button">
                <span>Scan Coverage Signals</span>
                <i aria-hidden="true"></i>
              </button>
            </article>
          </aside>

          <main class="srcbe-main srcbe-card">
            <p class="srcbe-kicker">Description</p>
            <h2 id="srcbe-description-title">Loading description...</h2>
            <div class="srcbe-quick-actions" role="toolbar" aria-label="Quick actions">
              <button id="srcbe-copy-summary" class="srcbe-action-button" type="button">Copy Report</button>
              <button id="srcbe-open-wiki" class="srcbe-action-button" type="button">Open Wiki</button>
              <button id="srcbe-rescan-news" class="srcbe-action-button" type="button">Rescan</button>
            </div>
            <p id="srcbe-action-feedback" class="srcbe-action-feedback" aria-live="polite"></p>
            <div id="srcbe-description-text" class="srcbe-description">Please wait while we resolve the best matching source.</div>
          </main>
        </div>

        <aside id="srcbe-news-drawer" class="srcbe-news-drawer" role="dialog" aria-modal="false" aria-hidden="true" aria-labelledby="srcbe-news-drawer-title">
          <div class="srcbe-drawer-head">
            <div>
              <p class="srcbe-kicker">Scan Results</p>
              <h2 id="srcbe-news-drawer-title">Coverage Signal Scanner</h2>
            </div>
            <button class="srcbe-icon-button" id="srcbe-close-drawer" type="button" aria-label="Close news drawer">&times;</button>
          </div>
          <p id="srcbe-drawer-status" class="srcbe-drawer-status" role="status" aria-live="polite" aria-atomic="true">Ready to scan.</p>
          <button id="srcbe-retry-news-drawer" class="srcbe-inline-retry srcbe-inline-retry-hidden" type="button">Retry Coverage Scan</button>
          <div id="srcbe-news-list" class="srcbe-news-list"></div>
        </aside>
      </section>
    `;
  }

  function applyHostIsolationStyles(root) {
    root.style.setProperty("all", "initial", "important");
    root.style.setProperty("position", "fixed", "important");
    root.style.setProperty("inset", "0", "important");
    root.style.setProperty("display", "block", "important");
    root.style.setProperty("width", "100vw", "important");
    root.style.setProperty("height", "100vh", "important");
    root.style.setProperty("z-index", "2147483647", "important");
    root.style.setProperty("pointer-events", "auto", "important");
  }

  function applyShadowOverlayStyles(styleElement) {
    loadOverlayCss()
      .then((cssText) => {
        if (cssText) {
          styleElement.textContent = scopeOverlayCss(cssText);
        }
      })
      .catch((error) => {
        console.warn("Unable to load isolated overlay styles.", error);
      });
  }

  function loadOverlayCss() {
    if (!overlayCssPromise) {
      overlayCssPromise = resolveOverlayCssText();
    }

    return overlayCssPromise;
  }

  function resolveOverlayCssText() {
    if (typeof window.__srcbeOverlayCss === "string") {
      return Promise.resolve(window.__srcbeOverlayCss);
    }

    if (chrome.runtime && typeof chrome.runtime.getURL === "function" && typeof fetch === "function") {
      return fetch(chrome.runtime.getURL("overlay.css"))
        .then((response) => (response.ok ? response.text() : ""));
    }

    return Promise.resolve("");
  }

  function scopeOverlayCss(cssText) {
    return String(cssText || "").replace(new RegExp(`#${ROOT_ID}`, "g"), ":host");
  }

  function cacheElements(root, shadowRoot) {
    elements.root = root;
    elements.shadowRoot = shadowRoot;
    elements.shell = shadowRoot.querySelector(".srcbe-shell");
    elements.query = shadowRoot.querySelector("#srcbe-query");
    elements.closeOverlayButton = shadowRoot.querySelector("#srcbe-close-overlay");
    elements.candidatePanel = shadowRoot.querySelector("#srcbe-candidate-panel");
    elements.candidateList = shadowRoot.querySelector("#srcbe-candidate-list");
    elements.status = shadowRoot.querySelector("#srcbe-status");
    elements.retryEntityButton = shadowRoot.querySelector("#srcbe-retry-entity");
    elements.cardImage = shadowRoot.querySelector("#srcbe-card-image");
    elements.imageFallback = shadowRoot.querySelector("#srcbe-image-fallback");
    elements.dataBody = shadowRoot.querySelector("#srcbe-data-body");
    elements.descriptionTitle = shadowRoot.querySelector("#srcbe-description-title");
    elements.copySummaryButton = shadowRoot.querySelector("#srcbe-copy-summary");
    elements.openWikiButton = shadowRoot.querySelector("#srcbe-open-wiki");
    elements.rescanNewsButton = shadowRoot.querySelector("#srcbe-rescan-news");
    elements.actionFeedback = shadowRoot.querySelector("#srcbe-action-feedback");
    elements.descriptionText = shadowRoot.querySelector("#srcbe-description-text");
    elements.scanButton = shadowRoot.querySelector("#srcbe-scan-button");
    elements.rangeButtons = shadowRoot.querySelectorAll(".srcbe-range-button");
    elements.qualityToggle = shadowRoot.querySelector("#srcbe-quality-toggle");
    elements.newsFiltersActive = shadowRoot.querySelector("#srcbe-news-filters-active");
    elements.newsStatus = shadowRoot.querySelector("#srcbe-news-status");
    elements.retryNewsButton = shadowRoot.querySelector("#srcbe-retry-news");
    elements.resultCount = shadowRoot.querySelector("#srcbe-result-count");
    elements.newsDrawer = shadowRoot.querySelector("#srcbe-news-drawer");
    elements.closeDrawer = shadowRoot.querySelector("#srcbe-close-drawer");
    elements.drawerStatus = shadowRoot.querySelector("#srcbe-drawer-status");
    elements.retryNewsDrawerButton = shadowRoot.querySelector("#srcbe-retry-news-drawer");
    elements.newsList = shadowRoot.querySelector("#srcbe-news-list");
    enforceCardImageStyles();
  }

  function wireEvents(root) {
    root.querySelectorAll("[data-close-overlay]").forEach((button) => {
      button.addEventListener("click", closeOverlay);
    });

    elements.closeDrawer.addEventListener("click", closeNewsDrawer);
    elements.scanButton.addEventListener("click", scanNews);
    elements.copySummaryButton.addEventListener("click", copySummaryToClipboard);
    elements.openWikiButton.addEventListener("click", openResolvedWikiPage);
    elements.rescanNewsButton.addEventListener("click", rescanNews);
    elements.retryEntityButton.addEventListener("click", retryEntityFetch);
    elements.retryNewsButton.addEventListener("click", retryNewsFetch);
    elements.retryNewsDrawerButton.addEventListener("click", retryNewsFetch);
    elements.rangeButtons.forEach((button) => {
      button.addEventListener("click", handleTimeRangeChange);
    });
    elements.qualityToggle.addEventListener("change", handleQualityToggle);

    elements.cardImage.addEventListener("error", () => {
      const fallbackUrl = elements.cardImage.dataset.fallbackUrl || "";

      if (fallbackUrl && elements.cardImage.src !== fallbackUrl) {
        elements.cardImage.src = fallbackUrl;
        return;
      }

      elements.cardImage.hidden = true;
      elements.imageFallback.hidden = false;
    });

    document.addEventListener("keydown", handleKeydown);
    updateFilterUiState();
    updateQuickActionState();
  }

  async function loadEntityDetails(text) {
    await loadEntityDetailsWithCandidate(text, null);
  }

  async function loadEntityDetailsWithCandidate(text, candidate) {
    const requestToken = ++latestEntityRequestToken;
    latestEntityQueryText = text || currentPayload.text || "";
    latestEntityCandidate = candidate || null;
    latestSummaryData = null;
    latestCardFields = [];
    setEntityLoadingState(true);
    setStatus("loading", "Gathering summary and entity details...");

    try {
      const response = await sendMessage({
        type: "SMART_RIGHT_CLICK_GET_ENTITY",
        text,
        candidate
      });

      if (requestToken !== latestEntityRequestToken) {
        return;
      }

      if (!response.ok) {
        throw new Error(response.error || "Unable to fetch summary right now.");
      }

      renderSummary(response.data.summary);
      renderEntityCard(response.data.card, text);
      saveAnalysisHistory();
      setEntityLoadingState(false);
      setStatus("success", "Analysis ready on this page.");
    } catch (error) {
      if (requestToken !== latestEntityRequestToken) {
        return;
      }

      console.error("Overlay entity load failed:", error);
      setEntityLoadingState(false);
      setStatus("error", error.message || "Unable to fetch summary right now.", { showRetry: true });
    }
  }

  async function startCandidateDiscovery(text) {
    const requestToken = ++latestCandidateRequestToken;

    try {
      const response = await sendMessage({
        type: "SMART_RIGHT_CLICK_SEARCH_CANDIDATES",
        text
      });

      if (requestToken !== latestCandidateRequestToken || !elements.root || !document.documentElement.contains(elements.root)) {
        return true;
      }

      if (!response.ok) {
        throw new Error(response.error || "Unable to search candidates right now.");
      }

      const data = response.data || {};
      candidateList = Array.isArray(data.candidates) ? data.candidates : [];

      if (!data.shouldShowPicker || candidateList.length < 2) {
        closeCandidatePicker();
        setCandidateSelectionMode(false);
        return false;
      }

      activeCandidateIndex = 0;
      setCandidateSelectionMode(true);
      setStatus("loading", "Choose the best match to continue.");
      openCandidatePicker();
      renderCandidateList();
      return true;
    } catch (error) {
      if (requestToken !== latestCandidateRequestToken || !elements.root || !document.documentElement.contains(elements.root)) {
        return true;
      }

      console.warn("Candidate discovery skipped:", error);
      closeCandidatePicker();
      setCandidateSelectionMode(false);
      setStatus("loading", "Candidate lookup is unavailable. Continuing with the selected text.");
      return false;
    }
  }

  function setCandidateSelectionMode(enabled) {
    if (!elements.root) {
      return;
    }

    elements.root.classList.toggle("srcbe-awaiting-candidate", Boolean(enabled));
  }

  function setEntityLoadingState(isLoading) {
    elements.root.classList.toggle("srcbe-entity-loading", Boolean(isLoading));

    if (!isLoading) {
      elements.descriptionTitle.classList.remove("srcbe-skeleton-text");
      elements.descriptionText.classList.remove("srcbe-skeleton-block");
      updateQuickActionState();
      return;
    }

    elements.descriptionTitle.textContent = "Loading description...";
    elements.descriptionText.textContent = "Loading summary...";
    elements.descriptionTitle.classList.add("srcbe-skeleton-text");
    elements.descriptionText.classList.add("srcbe-skeleton-block");
    renderDataSkeletonRows();
    updateQuickActionState();
  }

  function openCandidatePicker() {
    if (!elements.candidatePanel) {
      return;
    }

    isPickerOpen = true;
    elements.candidatePanel.classList.remove("srcbe-candidate-panel-hidden");
    elements.candidateList.setAttribute("aria-expanded", "true");
  }

  function closeCandidatePicker() {
    if (!elements.candidatePanel) {
      return;
    }

    isPickerOpen = false;
    elements.candidatePanel.classList.add("srcbe-candidate-panel-hidden");
    elements.candidateList.setAttribute("aria-expanded", "false");
    elements.candidateList.removeAttribute("aria-activedescendant");
    elements.candidateList.replaceChildren();
  }

  function renderCandidateList() {
    if (!elements.candidateList) {
      return;
    }

    const fragment = document.createDocumentFragment();

    candidateList.forEach((candidate, index) => {
      const item = document.createElement("button");
      const title = document.createElement("span");
      const description = document.createElement("span");
      const isActive = index === activeCandidateIndex;
      const itemId = `srcbe-candidate-option-${index}`;

      item.type = "button";
      item.id = itemId;
      item.className = `srcbe-candidate-item${isActive ? " srcbe-candidate-item-active" : ""}`;
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", isActive ? "true" : "false");
      item.tabIndex = isActive ? 0 : -1;
      item.addEventListener("click", () => {
        selectCandidate(index);
      });

      title.className = "srcbe-candidate-title";
      title.textContent = candidate.title || candidate.queryText || "Untitled";

      description.className = "srcbe-candidate-description";
      description.textContent = candidate.description || "No description available.";

      item.append(title, description);
      fragment.append(item);
    });

    elements.candidateList.replaceChildren(fragment);
    const activeItem = elements.candidateList.querySelector(".srcbe-candidate-item-active");
    if (activeItem) {
      elements.candidateList.setAttribute("aria-activedescendant", activeItem.id);
      if (isPickerOpen) {
        activeItem.focus({ preventScroll: true });
      }
    }
  }

  function selectCandidate(index) {
    const candidate = candidateList[index];

    if (!candidate) {
      return;
    }

    selectedCandidate = candidate;
    activeCandidateIndex = index;
    renderCandidateList();
    closeCandidatePicker();
    setCandidateSelectionMode(false);

    const nextText = candidate.queryText || candidate.title || currentPayload.text;

    if (elements.query) {
      elements.query.textContent = nextText;
    }

    loadEntityDetailsWithCandidate(nextText, {
      wikibaseItemId: candidate.id || "",
      queryText: nextText
    });
  }

  function renderSummary(summary) {
    latestSummaryData = {
      title: summary && summary.title ? summary.title : currentPayload.text,
      summary: summary && summary.summary ? summary.summary : NO_SUMMARY_MESSAGE
    };
    elements.descriptionTitle.textContent = latestSummaryData.title;
    elements.descriptionText.textContent = latestSummaryData.summary;
    elements.descriptionTitle.classList.remove("srcbe-skeleton-text");
    elements.descriptionText.classList.remove("srcbe-skeleton-block");
    updateQuickActionState();
  }

  function renderEntityCard(card, text) {
    renderCardImage(card && card.imageUrl, card && card.fallbackImageUrl);
    renderDataRows(card && card.fields, text);
    latestCardFields = Array.isArray(card && card.fields) ? card.fields : [];
    updateQuickActionState();
  }

  function renderCardImage(imageUrl, fallbackImageUrl) {
    if (!imageUrl) {
      elements.cardImage.removeAttribute("data-fallback-url");
      elements.cardImage.hidden = true;
      elements.imageFallback.hidden = false;
      return;
    }

    if (fallbackImageUrl) {
      elements.cardImage.dataset.fallbackUrl = fallbackImageUrl;
    } else {
      elements.cardImage.removeAttribute("data-fallback-url");
    }

    elements.cardImage.src = imageUrl;
    elements.cardImage.hidden = false;
    elements.imageFallback.hidden = true;
  }

  function enforceCardImageStyles() {
    if (!elements.cardImage) {
      return;
    }

    // Some host pages apply aggressive global img rules; enforce our rendering.
    elements.cardImage.style.setProperty("display", "block", "important");
    elements.cardImage.style.setProperty("position", "static", "important");
    elements.cardImage.style.setProperty("width", "auto", "important");
    elements.cardImage.style.setProperty("height", "auto", "important");
    elements.cardImage.style.setProperty("max-width", "100%", "important");
    elements.cardImage.style.setProperty("max-height", "min(34vh, 320px)", "important");
    elements.cardImage.style.setProperty("object-fit", "contain", "important");
    elements.cardImage.style.setProperty("object-position", "center center", "important");
    elements.cardImage.style.setProperty("padding", "0", "important");
    elements.cardImage.style.setProperty("margin", "0", "important");
  }

  function renderDataRows(fields, text) {
    const rows = Array.isArray(fields) && fields.length
      ? fields
      : [{ label: "Entity query", value: text || "Not available", tone: "query", sourceUrl: "" }];

    elements.dataBody.replaceChildren(
      ...rows.map((field) => {
        const row = document.createElement("tr");
        const labelCell = document.createElement("td");
        const valueCell = document.createElement("td");
        const valueText = document.createElement("div");
        const citation = buildCitationNode(field);

        labelCell.textContent = field.label || "Field";
        valueText.className = "srcbe-value-text";
        valueText.textContent = field.value || "Not available";
        valueCell.className = getValueToneClass(field);
        valueCell.append(valueText, citation);

        row.append(labelCell, valueCell);
        return row;
      })
    );
  }

  function renderDataSkeletonRows() {
    const fragment = document.createDocumentFragment();

    for (let index = 0; index < 5; index += 1) {
      const row = document.createElement("tr");
      row.className = "srcbe-skeleton-row";
      row.innerHTML = `
        <td><span class="srcbe-skeleton-chip"></span></td>
        <td><span class="srcbe-skeleton-line"></span></td>
      `;
      fragment.append(row);
    }

    elements.dataBody.replaceChildren(fragment);
  }

  function buildCitationNode(field) {
    const sourceUrl = typeof field.sourceUrl === "string" ? field.sourceUrl.trim() : "";
    const wrapper = document.createElement("div");
    wrapper.className = "srcbe-citation";

    if (!sourceUrl) {
      const fallback = document.createElement("span");
      fallback.className = "srcbe-citation-unavailable";
      fallback.textContent = "Source unavailable";
      wrapper.append(fallback);
      return wrapper;
    }

    const link = document.createElement("a");
    link.className = "srcbe-citation-link";
    link.href = sourceUrl;
    link.target = "_blank";
    link.rel = "noreferrer noopener";
    link.textContent = "View source statement";
    link.setAttribute("aria-label", `View source statement for ${field.label || "this field"}`);
    wrapper.append(link);
    return wrapper;
  }

  async function scanNews() {
    const requestToken = ++latestNewsRequestToken;
    const filterLabel = buildFilterStatusLabel(newsFilters);
    const requestFilters = { ...newsFilters };
    openNewsDrawer();
    elements.scanButton.disabled = true;
    elements.rescanNewsButton.disabled = true;
    setNewsState("loading", `Scanning coverage signals (${filterLabel})...`);
    resetNewsResultsState(true);

    try {
      const response = await sendMessage({
        type: "SMART_RIGHT_CLICK_SCAN_NEWS",
        text: currentPayload.text,
        filters: requestFilters
      });

      if (requestToken !== latestNewsRequestToken || !elements.root || !document.documentElement.contains(elements.root)) {
        return;
      }

      if (!response.ok) {
        throw new Error(response.error || "Unable to fetch news right now.");
      }

      const articles = response.data.articles || [];
      const activeFilters = response.data.filters || newsFilters;
      const providerLabel = buildProviderStatusLabel(response.data.providersUsed || [], response.data.providerErrors || []);
      const activeFilterLabel = buildFilterStatusLabel(activeFilters);

      if (!articles.length) {
        resetNewsResultsState();
        setNewsState("empty", `No coverage signal matches found (${activeFilterLabel}).`);
        return;
      }

      const providerPrefix = providerLabel ? `${providerLabel} ` : "";
      setNewsState("success", `${providerPrefix}Active filters: ${activeFilterLabel}.`);
      elements.resultCount.hidden = false;
      elements.resultCount.textContent = `${articles.length} result${articles.length === 1 ? "" : "s"}`;
      latestCoverageArticles = articles;
      renderArticles(articles);
    } catch (error) {
      if (requestToken !== latestNewsRequestToken || !elements.root || !document.documentElement.contains(elements.root)) {
        return;
      }

      console.error("Overlay news scan failed:", error);
      resetNewsResultsState();
      setNewsState("error", `${error.message || "Unable to fetch news right now."} (${filterLabel})`, { showRetry: true });
    } finally {
      if (requestToken === latestNewsRequestToken && elements.root && document.documentElement.contains(elements.root)) {
        elements.scanButton.disabled = false;
        elements.rescanNewsButton.disabled = false;
      }
    }
  }

  function resetNewsResultsState(withSkeleton = false) {
    elements.newsList.replaceChildren();
    elements.resultCount.hidden = true;
    latestCoverageArticles = [];

    if (withSkeleton) {
      renderNewsSkeletonRows();
    }
  }

  function renderNewsSkeletonRows() {
    const fragment = document.createDocumentFragment();

    for (let index = 0; index < 3; index += 1) {
      const item = document.createElement("article");
      item.className = "srcbe-article srcbe-article-skeleton";
      item.innerHTML = `
        <span class="srcbe-article-number">${String(index + 1).padStart(2, "0")}</span>
        <div>
          <div class="srcbe-skeleton-line srcbe-skeleton-line-wide"></div>
          <div class="srcbe-skeleton-line"></div>
        </div>
      `;
      fragment.append(item);
    }

    elements.newsList.replaceChildren(fragment);
  }

  function handleTimeRangeChange(event) {
    const button = event.currentTarget;
    const nextRange = button && button.dataset && button.dataset.range ? button.dataset.range : "";

    if (!nextRange || newsFilters.timeRange === nextRange) {
      return;
    }

    newsFilters.timeRange = nextRange;
    updateFilterUiState();
  }

  function handleQualityToggle(event) {
    newsFilters.highQuality = Boolean(event.currentTarget && event.currentTarget.checked);
    updateFilterUiState();
  }

  function updateFilterUiState() {
    elements.rangeButtons.forEach((button) => {
      const isActive = button.dataset.range === newsFilters.timeRange;
      button.classList.toggle("srcbe-range-button-active", isActive);
      button.setAttribute("aria-pressed", String(isActive));
    });

    elements.qualityToggle.checked = newsFilters.highQuality;
    elements.newsFiltersActive.textContent = `Active: ${buildFilterStatusLabel(newsFilters)}`;
  }

  function buildFilterStatusLabel(filters) {
    const range = filters && typeof filters.timeRange === "string" ? filters.timeRange : "7d";
    const qualityLabel = filters && filters.highQuality ? "trusted sources" : "all sources";
    return `${range}, ${qualityLabel}`;
  }

  async function copySummaryToClipboard() {
    const payload = buildClipboardPayload();

    if (!payload) {
      setQuickActionFeedback("Nothing to copy yet.");
      return;
    }

    try {
      await writeClipboard(payload);
      setQuickActionFeedback("Summary copied.");
    } catch (error) {
      console.error("Copy summary failed:", error);
      setQuickActionFeedback("Copy failed. Clipboard permission may be blocked.");
    }
  }

  function buildClipboardPayload() {
    const title = latestSummaryData && latestSummaryData.title ? latestSummaryData.title.trim() : "";
    const summary = latestSummaryData && latestSummaryData.summary ? latestSummaryData.summary.trim() : "";
    const keyFields = latestCardFields
      .filter((field) => field && field.label && field.value)
      .filter((field) => String(field.label).toLowerCase() !== "entity query")
      .slice(0, 6)
      .map((field) => `- ${field.label}: ${field.value}`);

    if (!title && !summary && !keyFields.length) {
      return "";
    }

    return [
      `Title: ${title || currentPayload.text || "Not available"}`,
      "",
      `Summary: ${summary || "No summary available."}`,
      "",
      "Key Fields:",
      keyFields.length ? keyFields.join("\n") : "- Not available",
      "",
      "Coverage Signals:",
      buildCoverageReportLines()
    ].join("\n");
  }

  function buildCoverageReportLines() {
    if (!latestCoverageArticles.length) {
      return "- Not scanned or no matches shown.";
    }

    return latestCoverageArticles
      .slice(0, 8)
      .map((article) => {
        const providers = Array.isArray(article.providers) && article.providers.length ? article.providers.join(" + ") : article.provider || "Unknown provider";
        return `- ${article.title || "Untitled"} (${providers}) ${article.url || ""}`.trim();
      })
      .join("\n");
  }

  async function writeClipboard(value) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(value);
      return;
    }

    const helper = document.createElement("textarea");
    helper.value = value;
    helper.setAttribute("readonly", "readonly");
    helper.style.position = "fixed";
    helper.style.top = "-9999px";
    document.body.append(helper);
    helper.select();
    document.execCommand("copy");
    helper.remove();
  }

  function openResolvedWikiPage() {
    const wikiUrl = buildResolvedWikiUrl();

    if (!wikiUrl) {
      setQuickActionFeedback("No resolved wiki page is available yet.");
      return;
    }

    window.open(wikiUrl, "_blank", "noopener,noreferrer");
  }

  function buildResolvedWikiUrl() {
    const title = latestSummaryData && latestSummaryData.title ? latestSummaryData.title.trim() : "";

    if (!title) {
      return "";
    }

    return `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/\s+/g, "_"))}`;
  }

  function rescanNews() {
    setQuickActionFeedback("Rescanning news with current filters...");
    resetNewsResultsState();
    scanNews();
  }

  function updateQuickActionState() {
    const hasSummary = Boolean(latestSummaryData && latestSummaryData.summary);
    const hasResolvedWiki = Boolean(
      latestSummaryData
      && latestSummaryData.title
      && latestSummaryData.summary
      && latestSummaryData.summary !== NO_SUMMARY_MESSAGE
    );
    const isEntityLoading = elements.root.classList.contains("srcbe-entity-loading");
    const hasWiki = hasResolvedWiki && Boolean(buildResolvedWikiUrl());
    elements.copySummaryButton.disabled = !hasSummary || isEntityLoading;
    elements.openWikiButton.disabled = !hasWiki || isEntityLoading;
    elements.rescanNewsButton.disabled = !currentPayload || !currentPayload.text;
  }

  function setQuickActionFeedback(message) {
    if (!elements.actionFeedback) {
      return;
    }

    elements.actionFeedback.textContent = message || "";
  }

  function renderArticles(articles) {
    const fragment = document.createDocumentFragment();

    articles.forEach((article, index) => {
      const item = document.createElement("article");
      item.className = "srcbe-article";

      const number = document.createElement("span");
      number.className = "srcbe-article-number";
      number.textContent = String(index + 1).padStart(2, "0");

      const title = document.createElement("a");
      title.href = article.url;
      title.target = "_blank";
      title.rel = "noreferrer";
      title.textContent = article.title;

      const meta = document.createElement("p");
      const providerLabel = Array.isArray(article.providers) && article.providers.length
        ? `${article.providers.join(" + ")} API`
        : `${article.provider || "Unknown"} API`;
      meta.textContent = [providerLabel, article.source || "Unknown source", formatDate(article.publishedAt)].filter(Boolean).join(" - ");

      const badges = buildArticleBadges(article);
      const body = document.createElement("div");
      body.append(title, meta, badges);

      item.append(number, body);
      fragment.append(item);
    });

    elements.newsList.replaceChildren(fragment);
  }

  function buildArticleBadges(article) {
    const badges = document.createElement("div");
    badges.className = "srcbe-badges";

    if (Array.isArray(article.providers) && article.providers.length > 1) {
      badges.append(createBadge("Provider overlap"));
    }

    if (article.isTrustedSource) {
      badges.append(createBadge("Trusted source"));
    }

    if (isRecentArticle(article.publishedAt)) {
      badges.append(createBadge("Recent"));
    }

    if (!badges.children.length) {
      badges.append(createBadge("Provider match"));
    }

    return badges;
  }

  function createBadge(label) {
    const badge = document.createElement("span");
    badge.className = "srcbe-badge";
    badge.textContent = label;
    return badge;
  }

  function isRecentArticle(value) {
    const timestamp = Date.parse(value || "");

    if (Number.isNaN(timestamp)) {
      return false;
    }

    return Date.now() - timestamp <= 7 * 24 * 60 * 60 * 1000;
  }

  function retryEntityFetch() {
    const nextText = latestEntityQueryText || currentPayload.text || "";

    if (!nextText) {
      return;
    }

    loadEntityDetailsWithCandidate(nextText, latestEntityCandidate);
  }

  async function saveAnalysisHistory() {
    if (!chrome.storage || !chrome.storage.sync || !chrome.storage.local || !latestSummaryData) {
      return;
    }

    try {
      const settings = await chrome.storage.sync.get({ enableHistory: false });

      if (!settings.enableHistory) {
        return;
      }

      const historyEntry = {
        query: latestEntityQueryText || currentPayload.text || "",
        title: latestSummaryData.title || "",
        summary: latestSummaryData.summary || "",
        wikiUrl: buildResolvedWikiUrl(),
        fields: latestCardFields.slice(0, 8),
        createdAt: Date.now()
      };
      const stored = await chrome.storage.local.get({ analysisHistory: [] });
      const history = Array.isArray(stored.analysisHistory) ? stored.analysisHistory : [];
      const deduped = history.filter((entry) => normalizeText(entry.title || entry.query) !== normalizeText(historyEntry.title || historyEntry.query));

      await chrome.storage.local.set({
        analysisHistory: [historyEntry, ...deduped].slice(0, 20)
      });
    } catch (error) {
      console.warn("Unable to save local analysis history.", error);
    }
  }

  function retryNewsFetch() {
    scanNews();
  }

  function openNewsDrawer() {
    if (!elements.newsDrawer.classList.contains("srcbe-is-open")) {
      drawerReturnFocusElement = getDeepActiveElement() instanceof HTMLElement ? getDeepActiveElement() : elements.scanButton;
    }

    elements.newsDrawer.classList.add("srcbe-is-open");
    elements.newsDrawer.setAttribute("aria-hidden", "false");

    if (elements.closeDrawer) {
      elements.closeDrawer.focus({ preventScroll: true });
    }
  }

  function closeNewsDrawer() {
    elements.newsDrawer.classList.remove("srcbe-is-open");
    elements.newsDrawer.setAttribute("aria-hidden", "true");

    if (drawerReturnFocusElement && document.documentElement.contains(drawerReturnFocusElement) && typeof drawerReturnFocusElement.focus === "function") {
      drawerReturnFocusElement.focus({ preventScroll: true });
    }

    drawerReturnFocusElement = null;
  }

  function closeOverlay() {
    latestCandidateRequestToken += 1;
    latestEntityRequestToken += 1;
    latestNewsRequestToken += 1;
    closeNewsDrawer();

    if (!elements.root) {
      return;
    }

    elements.root.classList.remove("srcbe-is-visible");
    document.removeEventListener("keydown", handleKeydown);

    setTimeout(() => {
      removeExistingOverlay();
      restorePreviousFocus();
    }, 240);
  }

  function removeExistingOverlay() {
    const existing = document.getElementById(ROOT_ID);

    if (existing) {
      existing.remove();
    }
  }

  function focusInitialOverlayControl() {
    const target = elements.closeOverlayButton || elements.shell;

    if (target && typeof target.focus === "function") {
      target.focus({ preventScroll: true });
    }
  }

  function restorePreviousFocus() {
    if (previouslyFocusedElement && document.documentElement.contains(previouslyFocusedElement) && typeof previouslyFocusedElement.focus === "function") {
      previouslyFocusedElement.focus({ preventScroll: true });
    }

    previouslyFocusedElement = null;
  }

  function trapOverlayFocus(event) {
    if (!elements.root || !document.documentElement.contains(elements.root)) {
      return;
    }

    const focusContainer = getActiveFocusContainer();
    const focusableElements = getFocusableElements(focusContainer);

    if (!focusableElements.length) {
      event.preventDefault();
      focusFallbackForContainer(focusContainer);
      return;
    }

    const firstElement = focusableElements[0];
    const lastElement = focusableElements[focusableElements.length - 1];
    const activeElement = getDeepActiveElement();

    if (event.shiftKey && (!activeElement || activeElement === firstElement || !focusContainer.contains(activeElement))) {
      event.preventDefault();
      lastElement.focus({ preventScroll: true });
      return;
    }

    if (!event.shiftKey && activeElement === lastElement) {
      event.preventDefault();
      firstElement.focus({ preventScroll: true });
    }
  }

  function getActiveFocusContainer() {
    if (elements.newsDrawer && elements.newsDrawer.classList.contains("srcbe-is-open")) {
      return elements.newsDrawer;
    }

    return elements.root;
  }

  function focusFallbackForContainer(container) {
    if (container === elements.newsDrawer && elements.closeDrawer) {
      elements.closeDrawer.focus({ preventScroll: true });
      return;
    }

    focusInitialOverlayControl();
  }

  function getDeepActiveElement() {
    const activeElement = document.activeElement;

    if (activeElement && activeElement.shadowRoot && activeElement.shadowRoot.activeElement) {
      return activeElement.shadowRoot.activeElement;
    }

    return activeElement;
  }

  function getFocusableElements(container) {
    return Array.from(container.querySelectorAll([
      "a[href]",
      "button:not([disabled])",
      "input:not([disabled])",
      "select:not([disabled])",
      "textarea:not([disabled])",
      "[tabindex]:not([tabindex='-1'])"
    ].join(","))).filter((element) => (
      !element.hidden
      && element.getAttribute("aria-hidden") !== "true"
      && element.offsetParent !== null
    ));
  }

  function handleKeydown(event) {
    if (event.key === "Tab") {
      trapOverlayFocus(event);
      return;
    }

    if (isPickerOpen) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        activeCandidateIndex = (activeCandidateIndex + 1) % candidateList.length;
        renderCandidateList();
        return;
      }

      if (event.key === "ArrowUp") {
        event.preventDefault();
        activeCandidateIndex = (activeCandidateIndex - 1 + candidateList.length) % candidateList.length;
        renderCandidateList();
        return;
      }

      if (event.key === "Enter") {
        event.preventDefault();
        selectCandidate(activeCandidateIndex);
        return;
      }

      if (event.key === "Escape") {
        event.preventDefault();
        if (elements.root && elements.root.classList.contains("srcbe-awaiting-candidate")) {
          closeOverlay();
        } else {
          closeCandidatePicker();
        }
        return;
      }
    }

    if (event.key === "Escape") {
      if (elements.newsDrawer && elements.newsDrawer.classList.contains("srcbe-is-open")) {
        closeNewsDrawer();
        return;
      }

      closeOverlay();
    }
  }

  function sendMessage(message) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(message, (response) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }

        resolve(response || { ok: false, error: "No response from extension." });
      });
    });
  }

  function setStatus(type, message, options = {}) {
    if (!elements.status) {
      return;
    }

    elements.status.classList.remove("srcbe-status-loading", "srcbe-status-success", "srcbe-status-error");
    elements.status.classList.add(`srcbe-status-${type}`);
    elements.status.querySelector("p").textContent = message;
    elements.retryEntityButton.classList.toggle("srcbe-inline-retry-hidden", !options.showRetry);
  }

  function setNewsState(type, message, options = {}) {
    elements.newsStatus.textContent = message;
    elements.drawerStatus.textContent = message;
    elements.newsList.dataset.state = type;
    elements.newsStatus.classList.remove("srcbe-state-loading", "srcbe-state-success", "srcbe-state-empty", "srcbe-state-error");
    elements.drawerStatus.classList.remove("srcbe-state-loading", "srcbe-state-success", "srcbe-state-empty", "srcbe-state-error");
    elements.newsStatus.classList.add(`srcbe-state-${type}`);
    elements.drawerStatus.classList.add(`srcbe-state-${type}`);
    const showRetry = Boolean(options.showRetry);
    elements.retryNewsButton.classList.toggle("srcbe-inline-retry-hidden", !showRetry);
    elements.retryNewsDrawerButton.classList.toggle("srcbe-inline-retry-hidden", !showRetry);
  }

  function applyQueryTheme(text) {
    const hue = pickHueFromText(text || "");
    elements.root.style.setProperty("--srcbe-query-hue", String(hue));
  }

  function pickHueFromText(text) {
    let hash = 0;

    for (let index = 0; index < text.length; index += 1) {
      hash = (hash << 5) - hash + text.charCodeAt(index);
      hash |= 0;
    }

    return Math.abs(hash) % 360;
  }

  function getValueToneClass(field) {
    const value = String(field.value || "").trim();
    const label = String(field.label || "").toLowerCase();

    if (field.tone === "query") {
      return "srcbe-tone-query";
    }

    if (!value || value === "Not available") {
      return "srcbe-tone-muted";
    }

    if (field.tone === "numeric" || /children|count|total|age/.test(label)) {
      const numeric = parseInt(value.replace(/[^\d-]/g, ""), 10);

      if (!Number.isNaN(numeric) && numeric > 2) {
        return "srcbe-tone-hot";
      }

      if (!Number.isNaN(numeric)) {
        return "srcbe-tone-mid";
      }
    }

    if (/website/.test(label) || /^https?:\/\//i.test(value)) {
      return "srcbe-tone-link";
    }

    return "srcbe-tone-default";
  }

  function buildProviderStatusLabel(providersUsed, providerErrors) {
    const usedLabel = providersUsed.length
      ? `Fetched via ${providersUsed.join(" + ")} API${providersUsed.length > 1 ? "s" : ""}.`
      : "";

    if (!providerErrors.length) {
      return usedLabel;
    }

    const failedProviders = providerErrors.map((item) => item.name).join(", ");

    return usedLabel ? `${usedLabel} ${failedProviders} currently unavailable.` : `${failedProviders} currently unavailable.`;
  }

  function formatDate(value) {
    const date = new Date(value);

    if (!value || Number.isNaN(date.getTime())) {
      return "";
    }

    return new Intl.DateTimeFormat(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric"
    }).format(date);
  }

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  function normalizeText(value) {
    return String(value || "").replace(/\s+/g, " ").trim().toLowerCase();
  }
})();
