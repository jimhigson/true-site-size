import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

import type { LocalOptions } from "./types.ts";

/**
 * the local command: the same measurement as the action, run straight on this
 * machine. It only works out the options - main does the rest, seeing them in
 * TRUE_SITE_SIZE_LOCAL
 */
const help = `true-site-size - measure your working tree, uncommitted edits and all

usage: true-site-size [options]

  --base <ref>      compare against this ref as your repo has it; repeat for
                    more (HEAD shows what your uncommitted edits change).
                    Default: base-refs in the config file, else where your
                    branch left the default branch
  --no-base         don't compare
  --config <file>   settings to use (default: true-site-size.json at the top
                    of the repo)
  --install         run install-command first (default: use what's installed)
  --no-build        measure what's already in serve-dir
  --runs <n>        measure this many times, in place of the config's runs
  --markdown <file> also write the report as the action's comment would be
  --verbose         list every request
  --help

Your checkout is built in place. Bases are built in a temporary worktree and
kept in ~/.true-site-size-cache. Nothing is posted, pushed or cleaned.`;

const fail = (message: string): never => {
  console.error(`true-site-size: ${message}`);
  process.exit(2);
};

const args = (() => {
  try {
    return parseArgs({
      options: {
        base: { type: "string", multiple: true },
        "no-base": { type: "boolean" },
        config: { type: "string" },
        install: { type: "boolean" },
        "no-build": { type: "boolean" },
        runs: { type: "string" },
        markdown: { type: "string" },
        verbose: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    }).values;
  } catch (e) {
    return fail(`${(e as Error).message}\n\n${help}`);
  }
})();

if (args.help) {
  console.log(help);
  process.exit(0);
}
if (args.base && args["no-base"]) fail("--base and --no-base contradict each other");
if (args.runs !== undefined && !/^[1-9]\d*$/.test(args.runs)) {
  fail(`--runs must be a whole number of at least 1, got "${args.runs}"`);
}

const workspace = (() => {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], { stdio: "pipe" })
      .toString()
      .trim();
  } catch {
    return fail("run this inside the git repository to measure");
  }
})();

const options: LocalOptions = {
  workspace,
  ...(args["no-base"] ? { bases: [] } : args.base && { bases: args.base }),
  ...(args.config && { configFile: resolve(args.config) }),
  install: args.install ?? false,
  build: !args["no-build"],
  ...(args.runs && { runs: Number(args.runs) }),
  ...(args.markdown && { markdown: resolve(args.markdown) }),
  verbose: args.verbose ?? false,
};
process.env["TRUE_SITE_SIZE_LOCAL"] = JSON.stringify(options);
// a dependency's, and nothing the person running this can act on
process.noDeprecation = true;
// its neighbour in dist, left out of this bundle
const mainModule = "./main.mjs";
await import(mainModule);
