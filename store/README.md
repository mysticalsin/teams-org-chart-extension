# Store listing images

These files are uploaded in the Chrome Web Store and Edge Add-ons dashboards. They are not part of `dist/teams-org-chart-extension-v*.zip`. Regenerate everything here with `npm run store-assets`.

The people in the screenshots are the fictional Contoso sample (`samples/contoso-organigram.html`), loaded into the real extension pages. They are not a capture from a live Teams tenant.

| File | Size | Where it goes |
| --- | --- | --- |
| `screenshot-popup-1280x800.jpg` | 1280×800 | Screenshot. Real toolbar popup beside the real workspace, both showing the Contoso sample. |
| `screenshot-organigram-1280x800.jpg` | 1280×800 | Screenshot. The organigram page the extension exports, opened from the Contoso sample. |
| `screenshot-graph-1280x800.jpg` | 1280×800 | Screenshot. The workspace graph view, with the Contoso sample in the extension's own storage. |
| `screenshot-capture-1280x800.jpg` | 1280×800 | Screenshot. The workspace capture form (Generate), filled with the sample's starting address. |
| `promo-small-440x280.png` | 440×280 | Small promotional tile on both stores. The extension's node mark, no text. |
| `promo-marquee-1400x560.png` | 1400×560 | Marquee / large promotional tile on both stores. A wider version of the same mark. |
| `icon-128.png` | 128×128 | Chrome Web Store icon. Same mark as `extension/icons`, drawn at 96×96 with the 16px transparent margin the store asks for. |
| `logo-300.png` | 300×300 | Edge Add-ons logo. Same mark, with a transparent margin. |

Chrome requires the 128×128 icon and at least one 1280×800 (or 640×400) screenshot. The promotional tiles are optional there and recommended. Edge requires a square logo (300×300 is the recommended size; 128×128 is the minimum) and accepts these screenshots at 1280×800. Edge's small tile is 440×280 and its large tile is 1400×560.

The icons inside the extension package (`extension/icons/icon-16.png` through `icon-128.png`) are the toolbar icons. Their pixel sizes match the manifest. Upload `store/icon-128.png` in the Chrome listing, not a resized screenshot.
