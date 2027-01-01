# true-site-size

A GitHub Action that measures **what your site truly costs to load**: the
network bytes a browser transfers, from a cold cache, until your app says it
is ready — then comments the change on every pull request.

File-size diffing (eg compressed-size actions) can tell you a chunk got
bigger, but not whether anyone downloads it eagerly. true-site-size loads your
built site in headless Chrome, drives a real user journey, and counts wire
bytes until your own `performance.mark(...)` fires and the network settles.
It catches:

- code that moved from a lazy chunk into the eager path (and vice versa)
- assets newly fetched at startup
- dependency upgrades that bloat the critical path
- the same asset downloaded twice (eg `crossorigin` mismatches defeating
  request coalescing — flagged with 🔁 on the comment)
- the real effect of compression and http/2 on the wire

## Quick start

1. Mark your app's readiness moments — one line each:

   ```js
   performance.mark("app-ready"); // eg when the main screen renders
   ```

2. Add the action to a pull-request workflow:

   ```yaml
   - uses: jimhigson/true-site-size@main
     with:
       install-command: npm ci
       build-command: npm run build
       serve-dir: dist
       scenarios: |
         [{ "name": "app", "url": "/", "mark": "app-ready" }]
   ```

It builds and measures both the PR head and the base ref, then posts (and
updates in place) a comment with the change.

## Comparing against several refs

`base-refs` is a JSON array — give it more than one ref and each becomes its
own column, so you can see a PR against, say, both `main` and your last
release at once:

```yaml
- uses: jimhigson/true-site-size@main
  with:
    install-command: pnpm install
    clean-command: pnpm clean
    base-refs: |
      ["main", "v1.4.0"]
    scenarios: |
      [{ "name": "app", "url": "/", "mark": "app-ready" }]
```

Each column header links to the exact commit measured and is annotated with
`git describe` — so `main` shows up as the release it descends from, eg
`v1.4.0-4-gabc1234`. To compare against the *latest* release tag without
hardcoding it, resolve it in a prior step:

```yaml
- id: lasttag
  run: echo "ref=$(git describe --tags --abbrev=0)" >> "$GITHUB_OUTPUT"
- uses: jimhigson/true-site-size@main
  with:
    base-refs: '["main", "${{ steps.lasttag.outputs.ref }}"]'
    scenarios: '[{ "name": "app", "url": "/", "mark": "app-ready" }]'
```

Omitting `base-refs` falls back to the PR's base branch (a single column), so
existing single-ref setups need nothing.

### Stacked PRs

A PR that targets another open PR's branch is stacked on it, and gets one more
column, first in the table: **stack parent**, the PR directly below it. So the table shows both
what this PR changes by itself and, against `main` or whatever `base-refs`
names, what the whole stack up to here changes. There's nothing to configure,
and `base-refs` needn't name the PR below. (With `base-refs` empty, a stacked
PR compares against the PR below and the default branch.)

Stacks are found by following each PR's base branch, so it doesn't matter which
tool made them. With `history-branch` set, the PR below is usually already
measured by its own run and isn't rebuilt, and the history chart continues
through the stack - see below.

## Keeping a long-lived PR's report fresh (eg a release PR)

A `pull_request` run only re-measures when *that PR's own branch* is pushed — it
does **not** re-fire when `main` advances underneath it. So a long-lived PR
whose branch rarely moves goes stale: merge a size-cutting change to `main` and
the open PR keeps showing the old numbers. A
[release-please](https://github.com/googleapis/release-please) release PR is the
classic case — it can lag several merges behind `main`, so its size report
misrepresents what the release actually ships.

Fix it by *also* measuring on push to `main` and pointing the comment at the
open release PR with `pr-number`:

```yaml
on:
  pull_request:
    branches: [main]
  push:
    branches: [main] # refresh the open release PR's report when main moves

jobs:
  size:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      # ...install + build setup...

      # on push to main, find the open release PR whose report to refresh
      - id: release-pr
        if: github.event_name == 'push'
        env:
          GH_TOKEN: ${{ github.token }}
        run: |
          n=$(gh pr list --state open --json number,headRefName \
                --jq 'map(select(.headRefName | startswith("release-please--")))[0].number')
          echo "number=$n" >> "$GITHUB_OUTPUT"

      - uses: jimhigson/true-site-size@main
        with:
          # a PR shows vs main and the last release; a push to main *is* main,
          # so it only compares against the last release
          base-refs: >-
            ${{ github.event_name == 'push' && '["v1.4.0"]' || '["main", "v1.4.0"]' }}
          # empty on a PR (comment lands on the event's PR); the release PR
          # number on a push, so its report reflects the just-merged code
          pr-number: ${{ steps.release-pr.outputs.number }}
          scenarios: '[{ "name": "app", "url": "/", "mark": "app-ready" }]'
```

On push to `main`, `pr-number` targets the open release PR; on a normal PR it's
empty, so the comment lands on the triggering PR as usual. An empty `pr-number`
with no PR in the event simply skips commenting.

## History: a timeline of past commits

Set `history-branch` and the comment gains a 📈 history section: a line chart of
the last `history-length` commits on the default branch, with a PR's own head as
the newest point, and a collapsed table linking each commit and its PR.

- **Where it's stored:** an orphan branch of your repo (created on the first
  write), one json file per `comment-key`. A push to the default branch appends
  its head's sizes, and a PR's run stores its own for the PRs stacked on it;
  PRs from forks only read it, so they still see the chart.
  The workflow needs `contents: write` for runs to record.
- **Bases are reused, not rebuilt:** each commit's full measurement (every
  row's request log and the disk file list) is stored on the branch too, under
  `results/`, keyed by the commit and a hash of everything that decides the
  bytes - the measured config, Chrome's major version and the measuring code.
  A base ref with an exact hit is read back instead of built and measured: on a
  typical PR the default branch's tip and release tags already are, so only the
  PR's head is built. The comment lists each reused base (♻️) with when it
  was measured.
  A miss builds the base as before and stores it for next time - failures
  included: rows that missed their marks, or a base that couldn't be built at
  all (shown as `could not be measured … (recorded …, not tried again)`).
  Under the same key they'd fail the same way, so they aren't retried. If a
  failure was a one-off (a network blip during install, say) or you've fixed
  its cause outside the measured config, bump `store-version` to re-measure
  everything.
- **What's plotted:** sizes in kB, one chart each, for whatever the journey
  flags with `"chart": true` - on a `startAgain` step it charts that visit's
  total, on a `row` step that row (eg `{ "startAgain": "game", "chart": true
  }`), and `"chart": "cumulative"` on a row step charts its visit's running
  total up to and including it - the table's Σ. With nothing flagged, every visit total is charted. Each chart's axis is
  fitted to its own range rather than pinned at zero, so small moves stay
  visible, and its title gives the latest size and its change across the
  window. Tagged commits are labelled 🏷️ on the axis and line. Mermaid charts
  can't link or show tooltips, so the collapsed table carries the links,
  messages and every size, charted or not. `chart` is presentation only: it
  doesn't affect which recorded commits are comparable.
- **Two views:** the commits since the latest release (or the latest
  `history-length` commits when no release is recorded), and the latest
  `history-releases` releases side by side - each with the PR's head as the
  newest point. Releases are tags matching `release-tag-pattern` (semver by
  default); backfill `releases:6` to measure them.
- **Stacks:** for a [stacked PR](#stacked-prs), the commits chart carries on
  past the default branch through each PR below it and up to the PR itself,
  with that part of the line in teal. Each PR's run records its latest
  measurement on the history branch (`prs.json`, apart from the default
  branch's history) for the PRs above it to chart. PRs in the stack that
  haven't been measured yet are left out and listed under the chart, as are any
  whose measurement predates their latest push. The releases chart is as for
  any other PR.
- **Comparability:** only commits measured under the same config (journey,
  compression, build command…) are charted together. Change the journey and
  the chart restarts; backfill to re-measure the past under the new config.

### Backfilling

`backfill` measures past commits into the history instead of the usual report.
It takes a comma-separated list of ranges (`v26.0.0..main`), counts of the
latest commits (`30`), the latest release tags (`releases:6`) and single refs
(`v24.0.0`) - eg `"30, releases:6"`. Run it from a manually dispatched
workflow:

```yaml
on:
  workflow_dispatch:
    inputs:
      range:
        description: 'commits to measure: "v26.0.0..main", or a count like 30'
        default: "30"

permissions:
  contents: write

jobs:
  backfill:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      # ...install + build setup, as for the normal run...
      - uses: jimhigson/true-site-size@main
        with:
          history-branch: true-site-size-history
          backfill: ${{ inputs.range }}
          timeout-ms: "18000000" # 5h - each commit is a full build + measure
          # identical measurement inputs to the normal run, or the points
          # won't be comparable
          scenarios: '[{ "name": "app", "url": "/", "mark": "app-ready" }]'
```

It walks the range's first-parent commits (one per merged PR) newest first,
pushes each result as soon as it's measured and skips commits already recorded,
so a backfill that runs out of `timeout-ms` (it stops cleanly before starting a
commit that would overrun) continues where it left off when rerun. A commit
that can't be built, or misses marks it predates, is recorded with its gaps
and not tried again - bump `store-version` to re-measure after a fix.

## Journeys: measuring interaction, not just navigation

The `journey` input is the full step language; `scenarios` above is sugar for
its simplest form. Steps run **in order, in one browser session with a shared
http cache**, so each `row` reports only its incremental bytes and the rows
sum to the real user journey:

```yaml
journey: |
  [
    { "goto": "/" },
    { "row": "main menu", "mark": "menu-ready" },
    { "click": "#play" },
    { "click": ".campaign-list li:first-child" },
    { "row": "start game", "mark": "first-gameplay" }
  ]
```

| step | does |
| --- | --- |
| `{ "goto": url }` | navigate (relative urls resolve against the local server) |
| `{ "click": selector }` | wait for the selector to exist and be visible (up to `step-timeout-ms`), scroll to it, send a *trusted* click to its centre (`display:contents` elements are clicked via their first descendant with a box) |
| `{ "waitFor": selector }` | wait (up to `step-timeout-ms`) until the selector is present in the dom |
| `{ "waitForGone": selector }` | wait until the selector is *no longer* present — eg a loading dialog has cleared before you click to dismiss it |
| `{ "keys": "ArrowDown Enter" }` | trusted key presses, space-separated (named keys or single characters); each is held briefly so per-frame input loops (eg a game) register it |
| `{ "script": "..." }` | evaluate in the page, awaited if it returns a promise — the escape hatch |
| `{ "row": name, "mark": markName }` | wait for the `performance.mark`, let the network settle, close the segment as a comment row |
| `{ "row": name, "marks": [m1, m2] }` | as `mark`, but waits for *all* the named marks - for apps whose readiness is several independently-loading parts |
| `{ "row": name, "mark": markName, "markTimeoutMs": 300000 }` | on any `row`, `markTimeoutMs` waits this long for its mark(s) instead of `mark-timeout-ms` - for one unusually slow row, without loosening the rest. Not part of the config hash, so changing it keeps the history charted together |
| `{ "row": name, "mark": markName, "since": "v2.0.0" }` | on any `row`, `since` (a sha or tag) is the commit the row needs - eg the one that added its mark. A ref that doesn't contain it skips the row, along with the row's own steps since the previous row, instead of waiting out a mark it never sets; its comparison cells show "—". Not part of the config hash |
| `{ "row": name, "mark": markName, "emoji": "🎮" }` | on any `row`, `emoji` badges it in the comment (everywhere the row is named) instead of the auto-assigned colour circle — the same field works on a `scenarios` entry |
| `{ "row": name, "mark": markName, "maxBytes": 300000 }` | on any `row`, fail the step when the row is over this size - see [size limits](#size-limits). Works on a `scenarios` entry too, and on `startAgain` to limit the visit's total |
| `{ "startAgain": name }` | relaunch the browser **cold** (empty cache, as if a new user arrived) — the rows that follow accumulate as a new *visit* with its own Σ rows and its own bolded total, so one journey (and one build) can measure several apps served from the same `serve-dir`. `name` (or `true` for nameless) labels the visit's total; as the journey's *first* step it just names the first visit |

Any step may also carry `"afterMark": markName` to wait for an app readiness
mark before acting. Deliberately *not* included: actionability heuristics,
retries, iframes — journeys are measurements, not e2e tests; use `script`
for anything exotic.

## Size limits

`maxBytes` fails the step when the PR's measured size is over a limit, so a
required check blocks the merge. On a `row` step (or a `scenarios` entry) it
limits that row's own bytes; on a `startAgain` step, its visit's total - as the
journey's first step, that's the first visit's:

```yaml
journey: |
  [
    { "startAgain": "game", "maxBytes": 2000000 },
    { "goto": "/" },
    { "row": "main menu", "mark": "menu-ready", "maxBytes": 300000 },
    { "click": "#play" },
    { "row": "start game", "mark": "first-gameplay" }
  ]
```

- Exactly at the limit passes. It's in bytes, while the comment's kB are 1024
  of them; the run log gives both exactly. Runs can vary by a few bytes, so
  leave a little room.
- What's compared is what the table shows: counted bytes, without
  `ignore-url-patterns` matches or `ignore-low-priority` fetches.
- The comment is posted first, saying what's over and by how much - or, when
  within the limit, how much room is left.
- A limited row that couldn't be measured fails too, whatever
  `fail-on-unmeasured` says. One skipped by its `since` isn't checked.
- Only the PR is held to limits, never a base ref. They aren't part of the
  config hash, so changing one doesn't re-measure anything.

## What the comment shows

- a row per journey segment, each given a colour circle (🟣🟠🔵🟡🟢🔴…) — or the
  row's own `emoji`, when the journey defines one — shown
  wherever the segment is named so it's easy to follow across the table and
  breakdowns: wire bytes for the PR, then a column per base ref showing the
  delta (with a severity emoji graded by the % change, à la
  [compressed-size-action](https://github.com/preactjs/compressed-size-action)),
  the relative % (📈 up / 📉 down), and the base's own bytes — stacked on their
  own lines. Segments are incremental, so (when there's more than one) each is
  followed by a `Σ so far` cumulative row — the running total to reach that
  point, in the same shape; the last one is the visit's end total. A journey
  with `startAgain` steps shows a 🔄 *cold restart* divider at each visit
  boundary; cumulative rows never sum across it, and every multi-row visit
  ends with its own bolded total (labelled with the visit's name).
  Each base column header links to
  the exact commit measured and is
  annotated with `git describe` (eg a branch shown as the release it descends
  from). Deltas smaller than `minimum-change-threshold` bytes show as unchanged
- a **per-file breakdown** grouped under a heading per base ref, with one
  entry per row: files whose transfer changed, matched across builds with
  content hashes stripped (`strip-hash`), new (🆕) and no-longer-loaded (🗑️)
  files flagged, identical files counted — "where did the bytes come from?"
  without leaving the PR. Changed rows are an expandable `<details>` by default
  (`collapse-breakdown: false` shows them inline); rows with no changes are a
  plain line, since there's nothing to reveal
- a **💾 total built size on disk** section below the loaded one: the
  compressed (as served) size of *every* file in `serve-dir`, loaded or not,
  with the relative (%) change and its own per-ref changed-files breakdown.
  Where the loaded bytes catch eager over-loading, this catches dead weight
  that ships but never loads — so the two can move in opposite directions (a
  PR can shrink the loaded path while growing the bundle, or vice versa).
  Disable with `measure-disk: false`
- 🔁 callouts for any url downloaded in full more than once in a segment — a
  standing duplicate-fetch bug in the app
- rows that could not be measured say why, explicitly: `unable to measure -
  mark "menu-ready" not seen within 60000ms`
- a link to the run log, which holds the full per-request evidence

Use `comment-key` to keep several independent comments on one PR (eg an app
and an admin UI, or a matrix over build targets).

## Determinism is verified, not assumed

Each measurement runs `runs` times (default 2) in fresh browser profiles, and
the minimum is reported. Runs are expected to agree to within
`spread-tolerance-bytes` (default 512 — http/2 header compression varies by a
few bytes with request arrival order). Spread within tolerance is shown as a
quiet footnote; spread above it triggers a prominent **determinism check
failed** warning, because deltas cannot be trusted while something loads
non-deterministically.

Measures taken so the numbers are reproducible and honest:

- **service worker registration disabled** during measurement — otherwise its
  background precache races the page and randomly absorbs bytes (its traffic
  is invisible to page-level accounting). By default `register()` rejects; for
  a page that treats that as fatal, `service-workers: absent` makes the browser
  look as if it has none, so the page loads its files itself. Files only the
  worker would fetch, eg a precache, still aren't counted
- **dedicated workers captured**: worker targets are attached paused, their
  network enabled, then released — so worker scripts and worker-initiated
  fetches are counted (and cannot wedge the settle detection)
- **non-localhost hosts resolve to nothing** — third-party variability is
  excluded; failed external requests are reported
- requests matching `ignore-url-patterns` are excluded from counts but shown,
  tagged, in the log — for endpoints whose response size legitimately varies
  (live database reads, feeds)
- with `ignore-low-priority`, `fetch()` requests the page makes with
  `priority: "low"` are likewise excluded but shown, tagged `low priority` —
  for speculative preloads of assets a later screen may need. An app marks a
  preload simply by fetching it with `fetch(url, { priority: "low" })`. Only
  `fetch()` requests qualify: chrome gives some other resource types (eg
  offscreen images) a low priority of its own accord, and those still count
- every wait is capped (`mark-timeout-ms`, `step-timeout-ms`,
  `settle-timeout-ms` — which names the in-flight urls when an app never
  stops requesting) and a whole-action watchdog (`timeout-ms`) guarantees a
  loud failure rather than a hung CI job

## Served like production

The built site is served over **http/2 with TLS** (a deliberately-public
self-signed localhost certificate ships with the action; headless Chrome
trusts it via spki pinning, which - unlike a blanket ignore-certificate-errors
- keeps the http cache enabled so caching behaves like production). h2's compressed headers and
multiplexing make both byte counts and request timing match what a production
host transfers — http/1.1 serving would overstate per-request overhead and
accidentally serialise parallel fetches. Response bodies are compressed per
the `compression` input: `gzip`, `br`, `zstd` or `none`. The level defaults to
a moderate setting per codec — gzip 8, brotli 4, zstd 6 — rather than each
codec's build-time maximum. Override with `compression-level`: a number
(ranges gzip 0–9, br 0–11, zstd 1–22) or `max` for the ceiling (gzip 9,
brotli 11, zstd 22).

`zstd` requires the runner's Node to be **≥ 22.15** (or ≥ 23.8) — earlier
versions lack zstd support in Node's `zlib`, and the action fails fast with a
clear message if asked for `zstd` on an older Node. Pin a new enough Node with
`actions/setup-node` (`node-version: 22`) before this step. `gzip`, `br` and
`none` work on any supported Node. The measuring browser also needs to
advertise `zstd` in `Accept-Encoding` (Chrome ≥ 123), which current runner
images satisfy.

## What lands in the action log

The PR comment stays terse; the run log holds the evidence. For every
measured ref and row, the log contains the per-request breakdown from the run
that produced the reported number, largest first:

```
[true-site-size] head / main menu: 1.23 MB over 118 requests, mark at 1.83s (per-request breakdown follows, largest first)
   697.8 kB  at    142ms  https://localhost:40123/assets/store-DJE4cVo5.js
    65.3 kB  at    187ms  https://localhost:40123/assets/sprites-BYouFVgw.webp
      267 B  at     98ms  https://localhost:40123/api/campaigns  [ignored - not counted]
      ...
```

Diffing two runs' breakdowns names the exact urls responsible for any delta.
Build output from `install-command`/`build-command` streams to the same log.

Base-ref measurements are cached by (base sha, measurement config) via
`actions/cache`, so repeat pushes to a pull request skip rebuilding and
re-measuring the unchanged base — the log says `base ... loaded from cache`.
With `history-branch` set they're also stored durably on that branch (see
History), which takes precedence - the log says `loaded from <branch>`. Either
way the comment notes the reuse and when the base was measured. Only
fully-successful base measurements are cached; the branch stores failures too
(see History).

## The config file

Settings can live in a `true-site-size.json` at the top of the repo, which both
the action and [local mode](#running-locally) read. The keys are the names of the
[inputs](#inputs), and the values can be plain JSON:

```json
{
  "install-command": "npm ci",
  "build-command": "npm run build",
  "compression": "br",
  "journey": [
    { "goto": "/" },
    { "row": "main menu", "mark": "menu-ready", "maxBytes": 300000 }
  ]
}
```

- A setting in the file wins over the same input in the workflow, so move each
  one rather than copying it. Anything not in the file still comes from the
  workflow, such as `base-refs` worked out by an earlier step.
- `github-token`, `backfill` and `pr-number` belong to one run, so they can't be
  set in the file. A name that isn't an input is an error.
- Moving the same settings from the workflow into the file doesn't re-measure
  anything or restart the history chart.
- `config-file` names a different file, eg when one repo measures several apps.

## Inputs

| input | default | |
| --- | --- | --- |
| `config-file` | `true-site-size.json` | JSON file of settings, read if it's there - see [the config file](#the-config-file) |
| `journey` | — | JSON array of steps (see above); takes precedence over `scenarios` |
| `scenarios` | — | sugar: JSON array of `{name, url, mark}`, each a goto+row |
| `install-command` | `""` | run in each checkout before building (empty skips) |
| `build-command` | `npm run build` | produces the site (empty skips) |
| `clean-command` | `""` | run in the workspace between the head and base builds, eg `pnpm clean` — bases build in a worktree outside the workspace, so this is only for builds that reach the workspace by other means |
| `serve-dir` | `dist` | directory served after building |
| `compression` | `gzip` | simulate the host: `gzip`, `br`, `zstd` or `none` (`zstd` needs Node ≥ 22.15) |
| `compression-level` | per codec | level for the chosen encoding, or `max`; ranges gzip 0–9, br 0–11, zstd 1–22; empty uses gzip 8 / br 4 / zstd 6 |
| `compress-extensions` | `[]` | JSON array of extensions the host compresses besides the usual text types (html, js, css, json, svg, webmanifest), eg `[".wasm", ".glb"]`; anything else counts at full size. Check what yours does - Cloudflare, for one, goes by content type. Part of the config, so setting it restarts the history chart |
| `runs` | `2` | repeats; agreement within tolerance is the determinism check |
| `spread-tolerance-bytes` | `512` | spread treated as h2 protocol noise |
| `service-workers` | `reject` | how service workers are blocked: `reject` fails their registration, `absent` hides that the browser has them at all - for pages that can load without one but not with a failed one. Part of the config, so setting it restarts the history chart |
| `minimum-change-threshold` | `1` | deltas below this many bytes show as unchanged (as compressed-size-action) |
| `ignore-url-patterns` | `[]` | JSON array of regexes excluded from counts |
| `ignore-low-priority` | `false` | exclude `fetch()`es made with `priority: "low"` (speculative preloads) from counts |
| `chrome-args` | `[]` | JSON array of extra flags Chrome is launched with, eg `["--enable-unsafe-swiftshader"]` for WebGL on gpu-less runners, `["--disable-dev-shm-usage"]` in a container with a small `/dev/shm` |
| `settle-ms` | `1500` | network quiet required after each mark |
| `mark-timeout-ms` | `60000` | per-row wait for the mark |
| `step-timeout-ms` | `20000` | per-step cap, eg a click target appearing |
| `settle-timeout-ms` | `30000` | cap on settling; errors with in-flight urls named |
| `timeout-ms` | `900000` | whole-action watchdog |
| `base-refs` | PR base | JSON array of refs to compare against, each its own column (linked + `git describe`'d), eg `["main", "v1.4.0"]`; empty uses the PR base branch. A stacked PR also gets a column for the PR below it |
| `strip-hash` | vite-style | regex stripped from filenames for per-file matching; `""` disables |
| `comment` | `true` | post/update the PR comment |
| `pr-number` | event PR | PR number to comment on; set it to comment from a non-PR event (eg a push to main updating an open release PR) |
| `collapse-breakdown` | `true` | fold the per-file breakdowns into one expandable line (nesting a line per ref, then per row) and the disk section into a line with its total; `false` shows them inline |
| `measure-disk` | `true` | also report total built size on disk (compressed as served, every file in serve-dir); `false` skips the cost on large sites |
| `comment-key` | `""` | maintain separate comments per key |
| `history-branch` | `""` | orphan branch recording each default-branch commit's sizes, charted in the comment; empty disables |
| `history-length` | `30` | how many recorded commits the history chart shows |
| `store-version` | `1` | part of the key stored measurements are reused under - bump it to re-measure everything, eg after a one-off failure was stored |
| `fail-on-unmeasured` | `false` | fail the step (after commenting) when head can't measure a row, so a required check blocks the merge; base refs failing never fail it |
| `backfill` | `""` | measure a range (`A..B`) or count (`N`) of past commits into `history-branch` instead of reporting |
| `github-token` | `${{ github.token }}` | for the comment |

Requires a Chrome/Chromium on the runner (preinstalled on GitHub's Ubuntu
runners; override with `CHROME_PATH`). Pages using WebGL need
`chrome-args: '["--enable-unsafe-swiftshader"]'` on gpu-less runners such as
GitHub's, so Chrome renders WebGL in software. Needs `pull-requests: write`
permission for the comment.

## Environment variables

These are read from the environment rather than passed as `with:` inputs, so
they can be set for local/advanced runs (eg under [`act`](https://github.com/nektos/act)):

| env var | |
| --- | --- |
| `CHROME_PATH` | path to the Chrome/Chromium binary, if not in a standard location |
| `TRUE_SITE_SIZE_CACHE_DIR` | directory the base-ref measurement is cached in, keyed by `(base sha, config)` |
| `TRUE_SITE_SIZE_OUTPUT_FILE` | also write the comment markdown to this file. Useful for local runs (eg `act`, where `GITHUB_STEP_SUMMARY` lives inside the container and isn't readable on the host) that want to read the report back out |
| `TRUE_SITE_SIZE_ALLOW_DESTRUCTIVE` | measure base refs even under `act` (see below) — set it only on a checkout you are content to have cleaned and worktree'd into |

## Running locally

There are two ways, and they answer different questions:

| | local mode | under `act` |
| --- | --- | --- |
| good for | **speed** - a quick edit, measure, edit loop | **accuracy** - the closest to what CI will say |
| runs | straight on your machine, with your Chrome, Node and OS | the real workflow, in a Linux container like the runner's |
| needs | Chrome, Node and a [config file](#the-config-file) | Docker and [`act`](https://github.com/nektos/act) |
| compares with a base | yes, by default | yes, with the flag shown below |

Local mode measures the same way, but your OS and Chrome version can differ from
the runner's, and so can the sizes. It builds the bases on your machine too, so
the *differences* it shows are like for like; take the absolute sizes, and
anything close to a [size limit](#size-limits), from `act` or from CI itself.

### Local mode: faster

With a [`true-site-size.json`](#the-config-file) at the top of your repo, run
this anywhere in it:

```sh
npx github:jimhigson/true-site-size
```

It builds and measures your working tree, uncommitted edits included, and prints
the sizes against the commit where your branch left the default branch:

```
                     size     vs where this left origin/main
load                 5.9 kB   +3.9 kB (+197.8%)
more                 181 B    no change
total (game)         6.1 kB   +3.9 kB (+178.7%)
built size on disk   5.1 kB   +3.9 kB (+327.0%)

load, files changed vs where this left origin/main:
     +3.9 kB  /lazy.js
```

| option | |
| --- | --- |
| `--base <ref>` | compare against this ref instead; repeat it for more. `--base HEAD` shows what your uncommitted edits change |
| `--no-base` | don't compare - the quickest |
| `--no-build` | measure what's already in `serve-dir` |
| `--install` | run `install-command` in your checkout first; by default it uses what you have installed |
| `--runs <n>` | measure this many times, in place of the config's `runs` |
| `--markdown <file>` | also write the report as the action would comment it |
| `--config <file>` | use another config file |
| `--verbose` | list every request |

- **Your checkout** is built in place, so `build-command` replaces your built
  files. Otherwise it's left alone: `clean-command` is never run there, and
  nothing is fetched, pushed or commented.
- **Bases** are refs as your repo has them, so `git fetch` first for the latest.
  Each is installed and built in a temporary git worktree, and its result kept
  in `~/.true-site-size-cache`, so only the first run against a commit is slow.
- **Going over a `maxBytes` limit** exits with status 1, as in CI.
- **Not included:** the history charts and the stack parent column.

### Under act: more accurate

[`act`](https://github.com/nektos/act) runs your workflow file itself in Docker.
From the top of your repo:

```sh
echo '{"pull_request":{"base":{"ref":"main"}}}' > /tmp/event.json
mkdir -p /tmp/tss
act pull_request -W .github/workflows/your-workflow.yml \
  --container-architecture linux/amd64 \
  -P ubuntu-latest=catthehacker/ubuntu:act-latest \
  -e /tmp/event.json \
  --env TRUE_SITE_SIZE_OUTPUT_FILE=/tmp/tss/report.md \
  --env TRUE_SITE_SIZE_ALLOW_DESTRUCTIVE=1 \
  --container-options "-v /tmp/tss:/tmp/tss"
```

The report is left in `/tmp/tss/report.md`. `TRUE_SITE_SIZE_ALLOW_DESTRUCTIVE`
turns on the comparison with the base, which is fetched from `origin`. It's safe
here because `act` works on a copy of your checkout - **leave it out if you add
`--bind`**, for the reasons below. That image has no Chrome, and Chrome
won't run as root (as `act` does) with its sandbox on, so the workflow needs a
step before this action to install it:

```yaml
- if: ${{ env.ACT }}
  run: |
    curl -fsSLo /tmp/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
    apt-get update && apt-get install -y /tmp/chrome.deb
    printf '#!/bin/sh\nexec google-chrome-stable --no-sandbox "$@"\n' > /usr/local/bin/chrome-no-sandbox
    chmod +x /usr/local/bin/chrome-no-sandbox
    echo CHROME_PATH=/usr/local/bin/chrome-no-sandbox >> "$GITHUB_ENV"
```

Measuring a base ref writes to the workspace: it runs `clean-command` there
(often `rm -rf dist node_modules`) and registers a git worktree in its
repository (checked out under the runner's temp dir). On a runner that is a throwaway checkout;
under [`act --bind`](https://github.com/nektos/act) the workspace is your own
working directory, where neither is welcome. So whenever `$ACT` is set the base
comparison is skipped and the report covers head alone, saying so in place of
the comparison columns. To compare anyway, on a checkout you're content to have
cleaned, add `--env TRUE_SITE_SIZE_ALLOW_DESTRUCTIVE=1`.

The comparison is skipped the same way, with the same head-only report, when
git cannot work in the workspace at all — as when the checkout is itself a git
worktree, whose `.git` is a file naming a gitdir that is not present inside the
container, so every git command answers `fatal: not a git repository: (null)`.

`install-command` and `build-command` run in the workspace either way: building
head is what there is to measure.

## Authorship

Built by Claude (an Anthropic AI agent), commissioned and directed by Jim
Higson. MIT licensed.
