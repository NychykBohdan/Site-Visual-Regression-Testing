## site-regression

Visual and technical regression checks for websites. Capture a **reference** before a change, capture a **copy** after it, and get a report of what broke.

Built on [Playwright](https://playwright.dev) and [pixelmatch](https://github.com/mapbox/pixelmatch). Console output and the report interface are in Ukrainian.

## What it checks

For every page on desktop, tablet and mobile:

*   **HTTP:** status codes, redirects, new 4xx/5xx responses
*   **JavaScript:** new page errors and `console.error` messages
*   **Layout:** horizontal overflow, broken images, missing header/main/footer, fonts that failed to load, page height
*   **SEO meta:** title, canonical, robots, Open Graph, JSON-LD, h1
*   **DOM structure:** a normalized skeleton diff
*   **Ads:** slots disappearing or changing size, fill rate, modal and sticky banners
*   **Pixels:** first screen, full page, header and footer, with ad slots masked out
*   **Performance:** CLS, LCP and TTFB

Each finding is rated **FAIL** (almost certainly a regression), **WARN** (worth a look) or **INFO**.

## Requirements

*   Node.js 22+
*   Chromium for Playwright

## Quick start

```plaintext
npm install
npx playwright install chromium

node src/discover.mjs https://example.com --per-type 5 --add-404   # build pages.json from the sitemap
node src/capture.mjs --ref before-deploy                            # capture the reference
# ... deploy ...
node src/check.mjs                                                  # capture a copy, compare, open the report
```

`check` exits with `0` if nothing failed, `1` if there is a FAIL and `2` on error, so you can run it in CI.

## Commands

| Command | Purpose |
| --- | --- |
| `discover <url>` | Build `pages.json` from robots.txt and the sitemaps. Respects `Disallow` and detects languages from `hreflang`. |
| `capture --ref [name]` / `--copy [name]` | Capture screenshots, rendered HTML and page metrics |
| `check [--since-ref name]` | Capture a copy of the reference's pages, compare them and open the report |
| `compare --ref a --copy b` | Compare two snapshots and write `report.html`, `.md` and `.json` |
| `compare-sites` | Compare the text content of source and target hosts (e.g. prod and preprod) |
| `list` | List snapshots and reports with their disk usage |
| `rm`, `prune` | Delete snapshots and reports by name, by age or by count |

Run any script as `node src/<command>.mjs`. Every command supports `--help`. Common options:

*   `--only home,about`, `--lang en`, `--viewports desktop`: limit the pages, languages or viewports
*   `--base https://staging.example.com`: capture a staging site against a production reference
*   `--auth user:pass`: HTTP Basic auth

## Report

`reports/<ref>__vs__<copy>/report.html` contains:

*   filters by status, viewport and language, plus text search
*   a viewer for each page: side by side, slider, overlay or diff, for the first screen or the full page

![report](docs/report.png)

## Configuration

*   `**pages.json**`**:** the pages to check (`slug`, `url`, and optional `lang`, `dynamic`, `infinite` and `expectStatus`)
*   `**config.json**`**:** site settings: first-party hosts, viewports, ad selectors, modal banners, pixel strips, languages. Anything you leave out falls back to the defaults in [`src/config.mjs`](src/config.mjs).

Multilingual sites are stored in one folder per language.

##