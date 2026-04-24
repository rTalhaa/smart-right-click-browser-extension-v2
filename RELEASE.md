# Release Checklist

Use this checklist before packaging Smart Right-Click for browser-store review or trusted distribution.

## Required Review

- Confirm `manifest.json` version has been bumped intentionally.
- Confirm `config.js` is not present in the package.
- Confirm provider API keys are only configured on the backend proxy.
- Confirm the production news proxy domain is listed exactly in `host_permissions` before publishing.
- Confirm privacy copy in README and the Options page matches the current data flow.
- Confirm support URL, privacy policy URL, screenshots, and store description are ready.

## Permission Justification

- `activeTab`: temporarily allows script/CSS injection into the active tab after the user selects text and clicks the context menu action.
- `contextMenus`: creates the `Analyze Selection` entry for highlighted text.
- `scripting`: injects `contentScript.js` and `overlay.css` after the explicit user gesture.
- `storage`: saves user preferences for proxy URL, scan enablement, and debug logging.
- Wikipedia/Wikidata host permissions: fetch public summary and structured entity data.
- News proxy host permission: sends optional coverage-scan requests to the configured backend endpoint.

## Package

```sh
npm test
npm run test:extension
npm run package
```

The package script creates `dist/smart-right-click-<version>.zip` and intentionally includes only extension runtime files, icons, README, and notice files. It excludes local secrets, tests, proxy server source, `node_modules`, reports, and debug artifacts.

## Manual Smoke Test

1. Load the packaged/unpacked extension in Chrome.
2. Highlight text on a normal HTTPS page.
3. Right-click and choose `Analyze Selection`.
4. Verify candidate picker behavior for `Apple`.
5. Verify unambiguous flow for `Cristiano Ronaldo`.
6. Verify Options opens and proxy settings can be saved.
7. Start the local proxy and verify coverage scanning.
8. Verify protected browser pages are skipped without fallback tabs.
