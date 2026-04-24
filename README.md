# Smart Right-Click Browser Extension

https://github.com/user-attachments/assets/e7e7b43e-3c1b-4a50-a7a7-f7cdecabc049

Premium Manifest V3 extension for Chrome and Edge.

Highlight text on any webpage -> right-click -> choose **Analyze Selection** -> open a cinematic same-page overlay with:
- query-focused header
- ambiguity-aware candidate picker when multiple close matches exist
- Wikipedia summary
- dynamic entity data card (table + image)
- animated right-side negative-news scanner drawer

## Video Demo

<video src="demo/smart-right-click-demo.mp4" controls width="100%"></video>

If the embedded player does not render in your GitHub view, open the demo directly:
[demo/smart-right-click-demo.mp4](demo/smart-right-click-demo.mp4)

## Ownership

This is a private proprietary project. See [NOTICE.md](NOTICE.md).

No open-source license is granted. Do not copy, redistribute, publish, sublicense, or reuse this code without explicit written permission from the owner.

## What It Does

1. Adds a single selection-only context menu item: `Analyze Selection`.
2. Captures highlighted text using `info.selectionText`.
3. Injects an in-page overlay into the current tab.
4. Renders:
   - searched query
   - candidate picker for ambiguous selections (top 3 choices)
   - full description (Wikipedia intro)
   - image + dynamic table fields from Wikidata when available
5. On **Scan Negative News**:
   - opens a right sliding drawer
   - calls all configured news providers (GNews + NewsAPI)
   - canonicalizes, deduplicates, and deterministically ranks results
   - labels provider attribution on status and per result row

## File Tree

```text
smart-right-click/
  manifest.json
  background.js
  contentScript.js
  overlay.css
  config.example.js
  demo/
    smart-right-click-demo.mp4
  icons/
    icon16.png
    icon48.png
    icon128.png
  NOTICE.md
  README.md
```

## Architecture

### `manifest.json`
- MV3 config
- service worker entry: `background.js`
- permissions: `activeTab`, `contextMenus`, `scripting`
- host permissions for Wikipedia, Wikidata, GNews, NewsAPI

### `background.js`
- creates one context menu item on install
- captures selected text
- injects the same-page overlay into the active webpage
- serves candidate search endpoint (`SMART_RIGHT_CLICK_SEARCH_CANDIDATES`) for ambiguity resolution
- fetches Wikipedia, Wikidata, GNews, and NewsAPI data for the overlay
- skips protected/non-injectable pages with a silent no-op + console warning

### `contentScript.js`
- owns the injected overlay UI
- renders and controls disambiguation picker (click + keyboard)
- renders the data card, description panel, and negative-news drawer on the same page
- requests external data from the background service worker through extension messages

### `overlay.css`
- scoped V2 overlay styling
- premium dark/violet visual system
- same-page modal, responsive layout, animated drawer, and interaction states

### `config.example.js`
- safe template for local API key config
- copy to `config.js` for local testing
- `config.js` is ignored by git and should not be committed

## Setup

## 1) Configure API Keys

Copy `config.example.js` to `config.js`, then edit `config.js`:

```js
const CONFIG = {
  GNEWS_API_KEY: "YOUR_GNEWS_KEY",
  NEWS_API_KEY: "YOUR_NEWSAPI_KEY"
};
```

Never commit real API keys.
Set `DEBUG` to `true` only when you want local service-worker logs for cache hits, misses, expiry, and eviction.

## 2) Load Extension (Chrome)

1. Open `chrome://extensions`
2. Enable **Developer mode**
3. Click **Load unpacked**
4. Select `smart-right-click` folder

## 3) Load Extension (Edge)

1. Open `edge://extensions`
2. Enable **Developer mode**
3. Click **Load unpacked**
4. Select `smart-right-click` folder

## Usage

1. Highlight text on any page (example: `Cristiano Ronaldo`)
2. Right-click -> `Analyze Selection`
3. If shown, choose a candidate from the picker (`ArrowUp/ArrowDown`, `Enter`, or click)
4. Review the same-page overlay summary + data card
5. Verify each data-card row citation line:
   - `View source statement` opens Wikidata statement source in a new tab when available
   - `Source unavailable` appears when no statement source exists for the row
6. Set news filters before scanning:
   - time range: `24h`, `7d`, or `30d`
   - source quality: `Trusted Sources` on/off
7. Use description quick actions:
   - `Copy Summary` copies title + summary + key fields
   - `Open Wiki` opens the resolved Wikipedia page
   - `Rescan` triggers a fresh news scan with current filters
8. Click `Scan Negative News` to open the overlay drawer and fetch news
9. Press `Esc` to close picker first, then drawer/overlay
10. On slow/error conditions:
   - skeleton placeholders appear while loading summary/card/news
   - retry actions appear for failed summary/news fetches
   - empty-result states stay distinct from error states

## Data Sources

- Summary + image: **Wikipedia API**
- Structured fields: **Wikidata API**
- News scanning: **GNews API + NewsAPI** (aggregate mode)

## Automated Tests

Install test dependencies once:

```sh
npm install
```

Run the CI-friendly smoke/regression suite:

```sh
npm test
```

The suite covers candidate picker behavior, summary/card rendering, news loading/success/empty/error/retry states, and protected-page no-op behavior without requiring live API keys.

## Validation Checklist

- Context menu appears only on selected text
- Single menu item only (`Analyze Selection`)
- Query opens in a same-page overlay on normal webpages
- Ambiguous queries (`Apple`, `Jordan`, `Paris`) show up to 3 candidate options
- Unambiguous queries (`Cristiano Ronaldo`, `Tim Cook`) skip candidate picker
- Picker keyboard controls work (`ArrowUp`, `ArrowDown`, `Enter`, `Esc`)
- Protected browser pages are silently skipped (no fallback tab)
- Full description shown
- Data card image renders when available
- Dynamic table fills with available fields
- Data-card rows with sources show `View source statement` links
- Citation links open in a new tab and point to the exact Wikidata statement anchor
- Rows without citation source show `Source unavailable`
- User can change news scan range (`24h`, `7d`, `30d`) before scanning
- Trusted source toggle changes news fetch behavior
- Scan status text shows active filters for loading/results/empty/error states
- Quick actions are visible in description panel and keyboard-accessible
- Copy Summary output includes title, summary, and key fields
- Open Wiki opens the resolved entity page when available
- Rescan resets news results and triggers a fresh fetch
- Skeleton UI appears for summary/card/news loading paths
- Error states include clear retry actions for entity/news requests
- Empty news results are shown distinctly from fetch errors
- Layout remains visually stable during async transitions
- Scan opens right-side drawer with animation
- Drawer is scrollable and closable (`X`, backdrop, `Esc`)
- News status shows provider usage
- News rows show provider attribution
- News rows are deduplicated across providers when only tracking parameters differ

## Known Limitations

- Entity detection is heuristic (demo quality)
- Client-side API keys are exposed (POC choice)
- Provider quotas and plan restrictions apply
- Wikipedia/Wikidata coverage varies by entity
- News quality and dedupe depend on provider response data

## Sharing Safely

- Keep the GitHub repository private.
- Share access only with trusted reviewers/collaborators.
- Do not add an open-source license unless you intentionally want to grant reuse rights.
- Rotate any API keys that were ever committed or shared.
- Use `config.example.js` in GitHub and keep real local keys in ignored `config.js`.
