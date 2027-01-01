import { createHash } from "node:crypto";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { formatComment, postComment } from "./comment.ts";
import { readConfigFile } from "./configFile.ts";
import { formatBytes, formatDuration } from "./formatBytes.ts";
import {
  appendHistory,
  backfillCommits,
  readStoredResult,
  resultFileFor,
  historyEntry,
  historyFileFor,
  mergeEntries,
  mergePrEntries,
  prsFileFor,
  readHistory,
  remoteTags,
} from "./history.ts";
import { formatHistory } from "./historyChart.ts";
import { assertLimitsValid, checkLimits, limitFailed, limitStanding } from "./limits.ts";
import { branchPoint, resolveLocalBase } from "./localBase.ts";
import { chromeMajorVersion, measure } from "./measure.ts";
import { gitFetch, run, runQuiet } from "./run.ts";
import {
  assertCompressionSupported,
  assertExtensionsValid,
  diskSizes,
  serve,
} from "./serve.ts";
import { mergedHead, mergedOnto, prsBelow } from "./stack.ts";
import { formatText } from "./textReport.ts";
import {
  addBaseWorktree,
  baseComparisonBlocker,
  removeBaseWorktree,
} from "./workspaceGit.ts";

import type {
  BaseRef,
  BuiltResult,
  Config,
  HistoryEntry,
  JourneyStep,
  LocalOptions,
  RowResult,
  StackedPr,
} from "./types.ts";

/**
 * a hash of the measuring code (measure.ts and serve.ts), set by the build,
 * so a change to how bytes are measured or served invalidates stored results
 * while changes elsewhere - the comment, the charts - don't. Unset when run
 * from source
 */
declare const MEASURE_VERSION: string | undefined;
/**
 * versions that measure exactly as an earlier one did, so results stored under
 * the earlier are still good. Keyed by hash, so the next edit to the measuring
 * code drops out of it. f4c3fdc3ddd0 only added compress-extensions and
 * service-workers, which are in the config hash when they're used
 */
const measuresAs: Record<string, string> = { "f4c3fdc3ddd0": "658cf2136d4f" };
const measureVersion =
  typeof MEASURE_VERSION === "undefined" ? "source" : (
    (measuresAs[MEASURE_VERSION] ?? MEASURE_VERSION)
  );

/**
 * set when run by the local command (cli.ts) rather than as the action: the
 * workspace is then a developer's own checkout, to be built in and otherwise
 * left alone, and the report is for their terminal
 */
const local: LocalOptions | null =
  process.env["TRUE_SITE_SIZE_LOCAL"] ?
    JSON.parse(process.env["TRUE_SITE_SIZE_LOCAL"])
  : null;

const workspace =
  local?.workspace ?? process.env["GITHUB_WORKSPACE"] ?? process.cwd();

/** the settings from the config file, which the action's inputs give way to */
let fileSettings = new Map<string, string>();
/** every setting asked for, to tell a misspelt one in the file by */
const knownSettings = new Set<string>();

/**
 * read a setting: from the config file, else an action input (the INPUT_* convention used by github actions).
 * An empty string counts as explicitly set when allowEmpty is given - eg
 * build-command "" means "skip the build", not "use the default"
 */
const input = (
  name: string,
  fallback: string,
  { allowEmpty = false }: { allowEmpty?: boolean } = {},
) => {
  knownSettings.add(name);
  const v = fileSettings.get(name) ?? process.env[`INPUT_${name.toUpperCase().replaceAll("-", "_")}`];
  if (v === undefined) return fallback;
  if (v === "" && !allowEmpty) return fallback;
  return v;
};

/**
 * whether the checkout's HEAD contains `since` (a sha or tag). Ancestry can't
 * be answered from a truncated history, so a shallow ci checkout is deepened
 * first
 */
const checkoutContains = (checkoutDir: string, since: string): boolean => {
  if (runQuiet("git rev-parse --is-shallow-repository", checkoutDir) === "true") {
    gitFetch("--unshallow --tags origin", checkoutDir);
  }
  try {
    runQuiet(`git rev-parse --verify --quiet ${since}^{commit}`, checkoutDir);
  } catch {
    gitFetch(`--tags origin ${since}`, checkoutDir);
  }
  try {
    runQuiet(`git merge-base --is-ancestor ${since} HEAD`, checkoutDir);
    return true;
  } catch (e) {
    // exit status 1 is git's "no"; anything else is a failure to answer
    if ((e as { status?: number }).status === 1) return false;
    throw new Error(`could not tell whether ${checkoutDir} contains ${since}`, {
      cause: e,
    });
  }
};

/**
 * the journey without the rows this checkout predates (see `since`), each
 * dropped together with its own steps since the previous row
 */
const stepsMeasurableIn = (
  steps: JourneyStep[],
  checkoutDir: string,
): JourneyStep[] => {
  const kept: JourneyStep[] = [];
  let rowSteps: JourneyStep[] = [];
  for (const step of steps) {
    if (step.row === undefined) {
      if (step.startAgain !== undefined) {
        kept.push(...rowSteps, step);
        rowSteps = [];
      } else {
        rowSteps.push(step);
      }
      continue;
    }
    if (step.since === undefined || checkoutContains(checkoutDir, step.since)) {
      kept.push(...rowSteps, step);
    }
    rowSteps = [];
  }
  return [...kept, ...rowSteps];
};

/** build a checkout and measure all scenarios against its served output */
const buildAndMeasure = async (
  checkoutDir: string,
  config: Config,
): Promise<BuiltResult> => {
  if (config.installCommand) run(config.installCommand, checkoutDir);
  if (config.buildCommand) run(config.buildCommand, checkoutDir);
  const serveDir = resolve(checkoutDir, config.serveDir);
  if (!existsSync(serveDir)) {
    throw new Error(`serve-dir does not exist after build: ${serveDir}`);
  }
  // the whole-site weight on disk (every file, loaded or not), compressed as
  // served - the complement to the loaded-to-ready bytes the browser measures
  const disk =
    config.measureDisk ?
      diskSizes(
        serveDir,
        config.compression,
        config.compressionLevel,
        config.compressExtensions,
      )
    : null;
  const server = await serve(
    serveDir,
    config.compression,
    config.compressionLevel,
    config.compressExtensions,
  );
  try {
    const measurable = stepsMeasurableIn(config.steps, checkoutDir);
    for (const step of config.steps) {
      if (step.row !== undefined && !measurable.includes(step)) {
        console.log(
          `[true-site-size] row "${step.row}" skipped: ${checkoutDir} predates ${step.since}`,
        );
      }
    }
    const steps = measurable.map((s) =>
      s.goto !== undefined ?
        { ...s, goto: new URL(s.goto, server.origin).href }
      : s,
    );
    const results = await measure(steps, config);
    // the browser must actually be able to decode the requested compression;
    // otherwise it received the uncompressed fallback and the numbers are wrong
    server.assertBrowserDecodes();
    return { results, disk };
  } finally {
    await server.close();
  }
};

const main = async () => {
  const configFile = input("config-file", "true-site-size.json");
  const settings = readConfigFile(
    local?.configFile ?? resolve(workspace, configFile),
  );
  if (settings) {
    fileSettings = settings;
    console.log(
      `[true-site-size] from ${local?.configFile ?? configFile}: ${[...settings.keys()].join(", ")}`,
    );
  } else if (local || configFile !== "true-site-size.json") {
    throw new Error(
      `no config file at ${local?.configFile ?? resolve(workspace, configFile)}${local ? " - the local command takes its settings from it (see the README's \"Running locally\")" : ""}`,
    );
  }

  // a journey is the full step language; the simpler `scenarios` input is
  // sugar for goto/row pairs
  const journeyInput = input("journey", "");
  const scenarios = JSON.parse(input("scenarios", "[]")) as {
    url: string;
    name?: string;
    mark?: string;
    emoji?: string;
    maxBytes?: number;
  }[];
  const scenarioSugar: JourneyStep[] = scenarios.flatMap((s, i) => [
    { goto: s.url },
    { row: s.name ?? `scenario ${i + 1}`, mark: s.mark, emoji: s.emoji, maxBytes: s.maxBytes },
  ]);
  const config: Config = {
    steps: journeyInput ? JSON.parse(journeyInput) : scenarioSugar,
    installCommand: input("install-command", "", { allowEmpty: true }),
    buildCommand: input("build-command", "npm run build", { allowEmpty: true }),
    cleanCommand: input("clean-command", ""),
    serveDir: input("serve-dir", "dist"),
    compression: input("compression", "gzip"),
    // null = use the encoding's default (gzip 8, br 4, zstd 6); otherwise a
    // number or the string "max" (resolved to the codec's maximum in serve)
    compressionLevel: (() => {
      const raw = input("compression-level", "").trim().toLowerCase();
      return raw === "" ? null : raw;
    })(),
    compressExtensions: JSON.parse(input("compress-extensions", "[]")),
    runs: Number(input("runs", "2")),
    stepTimeoutMs: Number(input("step-timeout-ms", "20000")),
    settleTimeoutMs: Number(input("settle-timeout-ms", "30000")),
    timeoutMs: Number(input("timeout-ms", "900000")),
    ignorePatterns: JSON.parse(input("ignore-url-patterns", "[]")),
    // fetch()es made with priority "low" are logged but not counted
    ignoreLowPriority: input("ignore-low-priority", "false") === "true",
    chromeArgs: JSON.parse(input("chrome-args", "[]")),
    serviceWorkers: (() => {
      const v = input("service-workers", "reject");
      if (v === "reject" || v === "absent") return v;
      throw new Error(`service-workers must be "reject" or "absent", got "${v}"`);
    })(),
    settleMs: Number(input("settle-ms", "1500")),
    markTimeoutMs: Number(input("mark-timeout-ms", "60000")),
    baseRefs: JSON.parse(input("base-refs", "[]")),
    commentKey: input("comment-key", ""),
    spreadToleranceBytes: Number(input("spread-tolerance-bytes", "512")),
    // same name, semantics and default as compressed-size-action: changes
    // below this many bytes display as unchanged
    minimumChangeThreshold: Number(input("minimum-change-threshold", "1")),
    stripHash: input("strip-hash", "(-[a-zA-Z0-9_-]{8})\\.", {
      allowEmpty: true,
    }),
    comment: input("comment", "true") === "true",
    // PR to comment on; empty falls back to the triggering event's PR (so a
    // push-to-main run can target an open release PR)
    prNumber: input("pr-number", ""),
    // collapse the per-file breakdown into expandable <details> (true) or show
    // it inline (false); unchanged rows are always a plain line either way
    collapsibleBreakdown: input("collapse-breakdown", "true") === "true",
    // also report the total built size on disk (every file, compressed as
    // served). Off skips compressing the whole site - cheaper on large builds
    measureDisk: input("measure-disk", "true") === "true",
    // per-commit history on an orphan branch, charted in the comment
    historyBranch: input("history-branch", ""),
    historyLength: Number(input("history-length", "30")),
    historyReleases: Number(input("history-releases", "6")),
    storeVersion: input("store-version", "1"),
    releaseTagPattern: input("release-tag-pattern", "^v?\\d+\\.\\d+\\.\\d+$"),
    backfill: input("backfill", ""),
    failOnUnmeasured: input("fail-on-unmeasured", "false") === "true",
    token: input("github-token", process.env["GITHUB_TOKEN"] ?? ""),
  };
  const unknown = [...fileSettings.keys()].filter((k) => !knownSettings.has(k));
  if (unknown.length) {
    throw new Error(`unknown setting in the config file: ${unknown.join(", ")}`);
  }
  if (local) {
    // a developer's checkout is never cleaned, and nothing leaves the machine
    config.cleanCommand = "";
    config.comment = false;
    config.historyBranch = "";
    config.backfill = "";
    if (local.runs) config.runs = local.runs;
  }
  if (config.backfill && !config.historyBranch) {
    throw new Error("backfill needs a history-branch to record into");
  }
  if (config.steps.length === 0) {
    throw new Error(
      "nothing to measure - set the `journey` or `scenarios` input",
    );
  }
  assertLimitsValid(config.steps);
  // fail fast on a bad/unsupported compression choice or out-of-range level,
  // before any expensive build runs (zstd needs Node >= 22.15)
  assertCompressionSupported(config.compression, config.compressionLevel);
  assertExtensionsValid(config.compressExtensions);

  // whole-process watchdog: the individual waits are all capped, but this
  // guarantees that nothing - including bugs in this action - can hang a ci
  // job indefinitely. unref so the pending timer cannot itself keep the
  // process alive after a successful finish
  setTimeout(() => {
    console.error(
      `[true-site-size] hard timeout: the whole action did not finish within ${config.timeoutMs}ms (timeout-ms input) - failing rather than hanging`,
    );
    process.exit(1);
  }, config.timeoutMs).unref();

  // decided before anything is built, so the run says up front that it will
  // report head alone - and, more to the point, so a workspace that must not
  // be written to is never cleaned or worktree'd into
  const baseSkippedReason = baseComparisonBlocker(workspace);
  if (baseSkippedReason) {
    console.warn(
      `[true-site-size] base comparison skipped: ${baseSkippedReason}`,
    );
  }

  const logBreakdown = (label: string, results: RowResult[]) => {
    if (local && !local.verbose) return;
    for (const r of results) {
      if (r.error) {
        console.log(`[true-site-size] ${label} / ${r.name}: ${r.error}`);
        continue;
      }
      console.log(
        `[true-site-size] ${label} / ${r.name}: ${formatBytes(r.bytes)} over ${r.requests} requests, mark at ${formatDuration(r.timeToMarkMs)} (per-request breakdown follows, largest first)`,
      );
      const sorted = [...(r.requestLog ?? [])].sort((a, b) => b.bytes - a.bytes);
      for (const { url, bytes, atMs, ignored, lowPriority } of sorted) {
        if (ignored) {
          console.log(
            `  ${formatBytes(bytes).padStart(9)}  at ${String(atMs).padStart(6)}ms  ${url}  [${lowPriority ? "low priority" : "ignored"} - not counted]`,
          );
          continue;
        }
        console.log(
          `  ${formatBytes(bytes).padStart(9)}  at ${String(atMs).padStart(6)}ms  ${url}`,
        );
      }
    }
  };

  // every base ref shares the measurement config, so they share a cache key;
  // the base sha distinguishes them on disk. The cache dir is persisted between
  // runs by actions/cache (see action.yml), so repeat pushes to a pr skip the
  // expensive rebuild of each unchanged base.
  const configHash = createHash("sha256")
    .update(
      JSON.stringify({
        // `chart` only picks what the history draws, `markTimeoutMs` only how
        // long to wait, `since` only which refs skip a row, and `maxBytes`
        // only what's too big, not what's measured
        steps: config.steps.map(
          ({ chart: _, markTimeoutMs: __, since: ___, maxBytes: ____, ...step }) => step,
        ),
        compression: config.compression,
        compressionLevel: config.compressionLevel,
        // only when set, so the hash - and so the history - of everyone
        // measuring without it is what it was before the input existed
        ...(config.compressExtensions.length > 0 && {
          compressExtensions: [...config.compressExtensions].sort(),
        }),
        ...(config.serviceWorkers !== "reject" && {
          serviceWorkers: config.serviceWorkers,
        }),
        runs: config.runs,
        settleMs: config.settleMs,
        ignorePatterns: config.ignorePatterns,
        ignoreLowPriority: config.ignoreLowPriority,
        serveDir: config.serveDir,
        buildCommand: config.buildCommand,
        // part of what's measured, and bumping it re-keys the cache so the
        // pre-disk array-shaped entries are never read back
        measureDisk: config.measureDisk,
      }),
    )
    .digest("hex")
    .slice(0, 16);
  // a full result stored on the history branch is reused only under this exact
  // key: the measured config, plus what else decides the bytes
  const storeKey = createHash("sha256")
    .update(
      JSON.stringify({
        configHash,
        chrome: chromeMajorVersion(),
        chromeArgs: config.chromeArgs,
        measureVersion,
        storeVersion: config.storeVersion,
      }),
    )
    .digest("hex")
    .slice(0, 16);
  /** store full results on the history branch, best-effort - a run that can't
   *  write (eg a PR from a fork) still reports */
  const storeResults = (
    added: HistoryEntry[],
    results: Record<string, BuiltResult>,
  ) => {
    try {
      appendHistory(workspace, config.historyBranch, historyFile, added, results);
    } catch (e) {
      console.warn(
        `[true-site-size] could not store results on ${config.historyBranch}: ${(e as Error).message}`,
      );
    }
  };
  const cacheDir =
    process.env["TRUE_SITE_SIZE_CACHE_DIR"] ??
    (process.env["GITHUB_ACTIONS"] || local ?
      join(homedir(), ".true-site-size-cache")
    : null);

  // base and backfill commits check out as worktrees *outside* the workspace:
  // anything resolved upward from a checkout inside it - node's modules, npm's
  // ancestor node_modules/.bin, pnpm's pnpm-workspace.yaml (and with it the
  // packageManager pin it governs by) - would otherwise come from head and leak
  // into the base's build
  const baseDir = join(
    process.env["RUNNER_TEMP"] ?? tmpdir(),
    // on a developer's machine, other runs may be going
    local ? `true-site-size-base-${process.pid}` : "true-site-size-base",
  );

  // optionally clear head's build state from the workspace before the first
  // base build, for builds that reach the workspace by other means. Run once:
  // once removed it stays removed. eg clean-command: pnpm clean
  let cleaned = false;
  const cleanOnce = () => {
    if (config.cleanCommand && !cleaned) {
      run(config.cleanCommand, workspace);
      cleaned = true;
    }
  };

  // the github event payload supplies the PR's base ref (the default to
  // compare against) and its number (for commenting)
  const eventPath = local ? undefined : process.env["GITHUB_EVENT_PATH"];
  const event =
    eventPath && existsSync(eventPath) ?
      JSON.parse(await import("node:fs").then((fs) => fs.readFileSync(eventPath, "utf8")))
    : {};
  const defaultBranch: string = event.repository?.default_branch ?? "main";
  const historyFile = historyFileFor(config.commentKey);

  /**
   * measure each commit the backfill spec names into the history, newest
   * first. Commits already recorded under this config are skipped and each
   * result is pushed as soon as it's measured, so a run cut short - or several
   * runs sharing a long range - pick up where the last left off. A commit that
   * can't be built (too old for today's toolchain, or from before the app
   * emitted its marks) is recorded with its error and not tried again -
   * bump store-version to re-measure after fixing what made it fail.
   */
  const backfill = async () => {
    const commits = backfillCommits(
      workspace,
      config.backfill,
      defaultBranch,
      new RegExp(config.releaseTagPattern),
    );
    const recorded = new Set(
      readHistory(workspace, config.historyBranch, historyFile)
        .filter((e) => e.configHash === configHash)
        .map((e) => e.sha),
    );
    const todo = commits.filter((sha) => !recorded.has(sha));
    console.log(
      `[true-site-size] backfill: ${commits.length} commit(s) in "${config.backfill}", ${commits.length - todo.length} already recorded, ${todo.length} to measure`,
    );
    const started = Date.now();
    let slowestMs = 0;
    for (const [i, sha] of todo.entries()) {
      // stop cleanly rather than have the watchdog kill a half-measured commit
      if (slowestMs && Date.now() - started + slowestMs * 1.2 > config.timeoutMs) {
        console.warn(
          `[true-site-size] backfill: stopping with ${todo.length - i} commit(s) left - another would likely overrun timeout-ms. Run the backfill again to continue`,
        );
        break;
      }
      const commitStarted = Date.now();
      console.log(
        `[true-site-size] backfill ${i + 1}/${todo.length}: measuring ${sha.slice(0, 9)}...`,
      );
      cleanOnce();
      let entry: HistoryEntry;
      const results: Record<string, BuiltResult> = {};
      try {
        addBaseWorktree(workspace, baseDir, sha);
        const built = await buildAndMeasure(baseDir, config);
        logBreakdown(`backfill ${sha.slice(0, 9)}`, built.results);
        entry = historyEntry(workspace, sha, configHash, built);
        // stored whole, so a later PR comparing against this commit needn't
        // build it - failed rows and all, since under the same key they'd
        // fail the same way again
        results[resultFileFor(sha, storeKey)] = {
          ...built,
          measuredAt: new Date().toISOString(),
        };
      } catch (e) {
        console.warn(
          `[true-site-size] backfill: ${sha.slice(0, 9)} could not be measured (recorded as an error): ${(e as Error).message}`,
        );
        entry = historyEntry(workspace, sha, configHash, {
          error: (e as Error).message,
        });
        results[resultFileFor(sha, storeKey)] = {
          results: [],
          disk: null,
          error: (e as Error).message,
          measuredAt: new Date().toISOString(),
        };
      } finally {
        removeBaseWorktree(workspace, baseDir);
      }
      appendHistory(workspace, config.historyBranch, historyFile, [entry], results);
      slowestMs = Math.max(slowestMs, Date.now() - commitStarted);
    }
  };

  if (config.backfill) {
    if (baseSkippedReason) {
      throw new Error(`backfill needs a usable git workspace: ${baseSkippedReason}`);
    }
    await backfill();
    return;
  }

  console.log("[true-site-size] measuring head...");
  const { results: head, disk: headDisk } = await buildAndMeasure(workspace, {
    ...config,
    ...(local && !local.install && { installCommand: "" }),
    ...(local && !local.build && { buildCommand: "" }),
  });
  logBreakdown("head", head);
  if (headDisk) {
    console.log(
      `[true-site-size] head total built size on disk: ${formatBytes(headDisk.total)} over ${Object.keys(headDisk.files).length} files`,
    );
  }

  const prBase = event.pull_request?.base?.ref;
  const serverUrl = process.env["GITHUB_SERVER_URL"];
  const repo = process.env["GITHUB_REPOSITORY"];
  const apiUrl = process.env["GITHUB_API_URL"] ?? "https://api.github.com";

  // a PR that targets another PR's branch is stacked on it. Knowing the stack
  // only adds to the report, so failing to read it just warns
  let stackBelow: StackedPr[] = [];
  if (!baseSkippedReason && prBase && prBase !== defaultBranch && repo && config.token) {
    try {
      stackBelow = await prsBelow(prBase, { apiUrl, repo, token: config.token });
    } catch (e) {
      console.warn(
        `[true-site-size] could not look for a PR stack: ${(e as Error).message}`,
      );
    }
  }
  const prBelow = stackBelow.at(-1);
  if (prBelow) {
    console.log(
      `[true-site-size] stacked on ${stackBelow.map((pr) => `#${pr.number}`).join(", ")} - also comparing against #${prBelow.number}, the PR below`,
    );
  }

  // explicit base-refs, else the PR base as a single ref - which for a stacked
  // PR is the default branch its stack is headed for, since the PR below gets
  // a column of its own. Each is measured and shown as its own column. Outside
  // a PR (or with neither), or where the workspace bars measuring a base at
  // all, head stands alone.
  const compareRefs =
    baseSkippedReason ? []
    : config.baseRefs.length ? config.baseRefs.filter((ref) => ref !== prBelow?.branch)
    : prBelow ? [defaultBranch]
    : prBase ? [prBase]
    : [];

  /**
   * fetch, identify and measure one base ref; never throws. `at` names the
   * commit to measure when it isn't the ref's tip, and `label` is what the
   * report calls it, in place of the ref's name and its git describe
   */
  const measureBaseRef = async (
    ref: string,
    { at = ref, label }: { at?: string; label?: string } = {},
  ): Promise<BaseRef> => {
    const base: BaseRef = { ref: label ?? ref, sha: null, describe: null, url: null };

    // resolve the ref first: a bad ref name or fetch failure marks just this
    // column rather than failing the whole run. --tags + a bounded depth let
    // `git describe` name the ref relative to the nearest release tag (eg
    // main -> v1.4.0-4-gabc123); the build only needs the tip
    try {
      if (local) {
        base.sha = resolveLocalBase(workspace, at);
        if (!base.sha) {
          base.error = `no "${ref}" in this repo - is it spelt right, or not fetched yet?`;
          base.results = null;
          base.disk = null;
          return base;
        }
      } else {
        gitFetch(`--tags --depth=100 origin ${at}`, workspace);
        base.sha = execSync("git rev-parse FETCH_HEAD", { cwd: workspace })
          .toString()
          .trim();
      }
    } catch {
      console.warn(`[true-site-size] could not fetch base ref "${ref}"`);
      base.error = `could not fetch ref "${ref}" - does it exist on origin?`;
      base.results = null;
      base.disk = null;
      return base;
    }
    try {
      if (label === undefined) {
        base.describe = execSync(`git describe --tags ${base.sha}`, {
          cwd: workspace,
        })
          .toString()
          .trim();
      }
    } catch {
      // no tag reachable within the fetched history - the linked sha stands in
    }
    base.url =
      serverUrl && repo ? `${serverUrl}/${repo}/commit/${base.sha}` : null;

    // a full measurement stored on the history branch under this exact key is
    // what building the base now would produce, so it's reused as is
    const stored =
      config.historyBranch ?
        readStoredResult(workspace, config.historyBranch, base.sha, storeKey)
      : null;
    if (stored?.error) {
      base.error = stored.error;
      base.results = null;
      base.disk = null;
      if (stored.measuredAt) base.measuredAt = stored.measuredAt;
      console.log(
        `[true-site-size] base (${ref} @ ${base.sha.slice(0, 9)}) failed when tried ${stored.measuredAt ?? "earlier"} (stored on ${config.historyBranch}) - not trying again: ${stored.error}`,
      );
      return base;
    }
    if (stored) {
      base.results = stored.results;
      base.disk = stored.disk;
      if (stored.measuredAt) base.measuredAt = stored.measuredAt;
      console.log(
        `[true-site-size] base (${ref} @ ${base.sha.slice(0, 9)}) loaded from ${config.historyBranch}, measured ${stored.measuredAt ?? "earlier"} - skipping its build and measurement`,
      );
      logBreakdown(`base ${ref} (stored)`, base.results);
      return base;
    }

    const cacheFile =
      cacheDir ?
        // a runner's cache is short-lived, but a developer's outlasts updates
        // to chrome and to this, which the store key also covers
        join(cacheDir, `base-${base.sha}-${local ? storeKey : configHash}.json`)
      : null;
    // the cache holds { results, disk }; a bare array is a pre-disk entry the
    // configHash bump should already exclude, but tolerate it as a miss
    const cached =
      cacheFile && existsSync(cacheFile) ?
        JSON.parse(readFileSync(cacheFile, "utf8"))
      : null;
    if (cached && !Array.isArray(cached)) {
      base.results = cached.results;
      base.disk = cached.disk ?? null;
      base.measuredAt = statSync(cacheFile!).mtime.toISOString();
      console.log(
        `[true-site-size] base (${ref} @ ${base.sha.slice(0, 9)}) loaded from cache - skipping its build and measurement`,
      );
      logBreakdown(`base ${ref} (cached)`, base.results!);
      return base;
    }

    console.log(`[true-site-size] measuring base (${ref})...`);
    cleanOnce();
    try {
      // by sha, not FETCH_HEAD: the stored-result lookup has since fetched
      // the history branch, which repoints FETCH_HEAD at its tip
      addBaseWorktree(workspace, baseDir, base.sha);
      const built = await buildAndMeasure(baseDir, config);
      base.results = built.results;
      base.disk = built.disk;
      logBreakdown(`base ${ref}`, base.results);
      // only cache fully-successful measurements: an error row (eg a missing
      // mark, or a flaky run) must not persist for this sha
      if (cacheFile && base.results.every((r) => !r.error)) {
        mkdirSync(cacheDir!, { recursive: true });
        writeFileSync(
          cacheFile,
          JSON.stringify({ results: base.results, disk: base.disk }),
        );
        console.log("[true-site-size] base result cached for future runs");
      }
      // stored failed rows and all: under the same key they'd fail again
      if (config.historyBranch) {
        storeResults([], {
          [resultFileFor(base.sha, storeKey)]: {
            ...built,
            measuredAt: new Date().toISOString(),
          },
        });
      }
    } catch (e) {
      console.warn(
        `[true-site-size] base ${ref} could not be measured (its column will say so): ${(e as Error).message}`,
      );
      base.error = (e as Error).message;
      base.results = null;
      base.disk = null;
      // a build that failed is recorded too, so it isn't tried again
      if (config.historyBranch) {
        storeResults([], {
          [resultFileFor(base.sha, storeKey)]: {
            results: [],
            disk: null,
            error: base.error,
            measuredAt: new Date().toISOString(),
          },
        });
      }
    } finally {
      removeBaseWorktree(workspace, baseDir);
    }
    return base;
  };

  const bases: BaseRef[] = [];
  // the PR below comes first: against it, the delta is this PR's own doing
  const belowBase =
    prBelow &&
    (await measureBaseRef(prBelow.branch, {
      at: mergedOnto(workspace, event.pull_request.head.sha) ?? prBelow.branch,
      label: "stack parent",
    }));
  if (belowBase) bases.push(belowBase);
  if (local && !local.bases && !config.baseRefs.length && !baseSkippedReason) {
    const point = branchPoint(workspace);
    if (point) {
      bases.push(await measureBaseRef(point.label, { at: point.sha, label: point.label }));
    } else {
      console.warn(
        "[true-site-size] no default branch found to compare against - name a ref with --base",
      );
    }
  }
  for (const ref of (!baseSkippedReason && local?.bases) || compareRefs) {
    bases.push(await measureBaseRef(ref));
  }

  // history: a push to the default branch records its head; every run charts
  // the recorded commits, a PR's head joining them as the newest point.
  // History is optional garnish on the report, so its failures only warn
  let historySection = "";
  if (config.historyBranch && !baseSkippedReason) {
    try {
      const sha = process.env["GITHUB_SHA"];
      const isDefaultPush =
        process.env["GITHUB_EVENT_NAME"] === "push" &&
        process.env["GITHUB_REF"] === `refs/heads/${defaultBranch}`;
      const headEntry =
        sha ?
          historyEntry(workspace, sha, configHash, { results: head, disk: headDisk })
        : null;
      let entries = readHistory(workspace, config.historyBranch, historyFile);
      if (isDefaultPush && headEntry) {
        // main's head, stored whole: the base most PRs will compare against
        appendHistory(
          workspace,
          config.historyBranch,
          historyFile,
          [headEntry],
          {
            [resultFileFor(headEntry.sha, storeKey)]: {
              results: head,
              disk: headDisk,
              measuredAt: new Date().toISOString(),
            },
          },
        );
        entries = mergeEntries(entries, [headEntry]);
      }

      // a PR's head is recorded too, apart from the default branch's history,
      // for the PRs stacked on it: their charts plot it, and the next one up
      // compares against it. A fork's run can't write, so doesn't try
      const prsFile = prsFileFor(config.commentKey);
      const prEntries: HistoryEntry[] = [];
      const measuredPr = event.pull_request;
      const measuredHeadSha =
        // only when the PR's merge commit is what was checked out and measured
        (
          measuredPr &&
          runQuiet("git rev-parse HEAD", workspace) === sha &&
          mergedOnto(workspace, measuredPr.head.sha)
        ) ?
          (measuredPr.head.sha as string)
        : null;
      if (headEntry && measuredHeadSha) {
        prEntries.push({
          ...headEntry,
          pr: measuredPr.number,
          subject: measuredPr.title,
          prHead: measuredHeadSha,
        });
      }
      const belowEntry: HistoryEntry | null =
        prBelow && belowBase?.sha && belowBase.results ?
          {
            ...historyEntry(workspace, belowBase.sha, configHash, {
              results: belowBase.results,
              disk: belowBase.disk ?? null,
            }),
            pr: prBelow.number,
            subject: prBelow.title,
            // the PR below may have been pushed to since this run's merge
            // commit was made, so its head is read from what was measured
            prHead:
              belowBase.sha === prBelow.headSha ?
                prBelow.headSha
              : (mergedHead(workspace, belowBase.sha) ?? belowBase.sha),
          }
        : null;
      if (belowEntry) prEntries.push(belowEntry);
      if (prEntries.length && measuredPr?.head.repo?.full_name === repo) {
        try {
          appendHistory(
            workspace,
            config.historyBranch,
            prsFile,
            prEntries,
            measuredHeadSha ?
              {
                [resultFileFor(sha!, storeKey)]: {
                  results: head,
                  disk: headDisk,
                  measuredAt: new Date().toISOString(),
                },
              }
            : {},
            mergePrEntries,
          );
        } catch (e) {
          console.warn(
            `[true-site-size] could not record this PR on ${config.historyBranch}: ${(e as Error).message}`,
          );
        }
      }

      const recordedPrs =
        prBelow ? readHistory(workspace, config.historyBranch, prsFile) : [];
      const stackMeasurements = stackBelow.map((pr) => ({
        pr,
        entry:
          pr === prBelow && belowEntry ?
            belowEntry
          : recordedPrs.find((e) => e.pr === pr.number && e.configHash === configHash),
      }));

      historySection = formatHistory(entries, isDefaultPush ? null : headEntry, {
        configHash,
        length: config.historyLength,
        tags: remoteTags(workspace),
        defaultBranch,
        commitUrl: (s) => (serverUrl && repo ? `${serverUrl}/${repo}/commit/${s}` : null),
        prUrl: (n) => (serverUrl && repo ? `${serverUrl}/${repo}/pull/${n}` : null),
        headLabel: event.pull_request ? "this PR" : "head",
        commentKey: config.commentKey,
        isRelease: (tag) => new RegExp(config.releaseTagPattern).test(tag),
        releases: config.historyReleases,
        ...(prBelow && {
          stack: {
            entries: stackMeasurements.flatMap(({ entry }) => entry ?? []),
            outdated: new Set(
              stackMeasurements
                .filter(({ pr, entry }) => entry && entry.prHead !== pr.headSha)
                .map(({ pr }) => pr.number),
            ),
            unmeasured: stackMeasurements
              .filter(({ entry }) => !entry)
              .map(({ pr }) => pr.number),
          },
        }),
        charted: {
          visits: new Set(head.filter((r) => r.visitChart).map((r) => r.visit ?? 0)),
          rows: new Map(
            head.flatMap((r) => (r.chart ? [[r.name, r.chart] as const] : [])),
          ),
        },
      });
    } catch (e) {
      console.warn(`[true-site-size] history unavailable: ${(e as Error).message}`);
    }
  }

  const runUrl =
    process.env["GITHUB_RUN_ID"] ?
      `${process.env["GITHUB_SERVER_URL"]}/${process.env["GITHUB_REPOSITORY"]}/actions/runs/${process.env["GITHUB_RUN_ID"]}`
    : undefined;
  // only head is held to the limits: a base over one is already merged
  const limits =
    config.steps.some((s) => s.maxBytes !== undefined) ?
      checkLimits(stepsMeasurableIn(config.steps, workspace), head)
    : [];
  const body = formatComment(head, bases, {
    runUrl,
    commentKey: config.commentKey,
    stripHash: config.stripHash,
    spreadToleranceBytes: config.spreadToleranceBytes,
    minimumChangeThreshold: config.minimumChangeThreshold,
    collapsibleBreakdown: config.collapsibleBreakdown,
    headDisk,
    measureDisk: config.measureDisk,
    baseSkippedReason,
    limits,
    historySection,
  });
  if (local) {
    console.log(
      `\n${formatText(head, bases, { ...config, headDisk, limits })}\n`,
    );
    if (local.markdown) writeFileSync(local.markdown, body);
  } else {
    console.log(body);
  }

  // an explicit pr-number wins (eg a push-to-main run updating an open release
  // PR); otherwise comment on the PR that triggered the run
  const issueNumber = config.prNumber ? Number(config.prNumber) : event.pull_request?.number;
  if (config.comment && issueNumber && config.token) {
    await postComment(body, {
      token: config.token,
      repo: process.env["GITHUB_REPOSITORY"]!,
      issueNumber,
      commentKey: config.commentKey,
      apiUrl,
    });
    console.log("[true-site-size] comment posted");
  }

  // expose results for downstream steps
  const summaryPath = local ? undefined : process.env["GITHUB_STEP_SUMMARY"];
  if (summaryPath) {
    await import("node:fs").then((fs) => fs.appendFileSync(summaryPath, body));
  }

  // also write the comment markdown to an explicit file when asked. Useful for
  // local runs (eg via act, where GITHUB_STEP_SUMMARY is inside the container
  // and not readable on the host) that want to read the report back out.
  const outputFile = process.env["TRUE_SITE_SIZE_OUTPUT_FILE"];
  if (outputFile) {
    writeFileSync(outputFile, body);
  }

  // failed only now, so the comment still says which rows and why
  const unmeasured = head.filter((r) => r.error);
  if (config.failOnUnmeasured && unmeasured.length > 0) {
    console.error(
      `[true-site-size] failing (fail-on-unmeasured): head could not measure ${unmeasured
        .map((r) => `"${r.name}" (${r.error})`)
        .join(", ")}`,
    );
    process.exitCode = 1;
  }
  for (const check of limits) {
    if (local) {
      // the terminal report has already said how each stands
      if (limitFailed(check)) process.exitCode = 1;
      continue;
    }
    const exact = `${check.bytes === null ? "" : `${check.bytes} bytes, `}limit ${check.maxBytes} bytes`;
    if (limitFailed(check)) {
      console.error(
        `[true-site-size] failing (maxBytes): "${check.name}" is ${limitStanding(check)} (${exact})`,
      );
      process.exitCode = 1;
    } else {
      console.log(
        `[true-site-size] "${check.name}" is ${limitStanding(check)} (${exact})`,
      );
    }
  }
};

main().catch((e) => {
  console.error(local && !local.verbose ? `true-site-size: ${(e as Error).message}` : e);
  process.exit(1);
});
