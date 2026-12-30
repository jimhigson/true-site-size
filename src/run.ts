import { execSync } from "node:child_process";

/** run a command in a directory, announcing it and letting its output through */
export const run = (cmd: string, cwd: string) => {
  console.log(`[true-site-size] $ ${cmd} (in ${cwd})`);
  execSync(cmd, { cwd, stdio: "inherit" });
};

/**
 * run a command for its trimmed stdout, with nothing announced and nothing
 * written to the log - for probes whose failure is an expected answer rather
 * than something to report (execSync's default lets the child's stderr
 * through, which would print eg git's "fatal: ..." for a question we asked)
 */
export const runQuiet = (cmd: string, cwd: string) =>
  execSync(cmd, { cwd, stdio: "pipe" }).toString().trim();

/** how many times a fetch is tried before its failure is the caller's */
const fetchAttempts = 3;

/**
 * `git fetch <args>`, given up on and retried when the network stalls. Git
 * itself waits on a dead connection indefinitely, and the action's own
 * watchdog can't fire while a synchronous command runs. The limit is 1 byte/s
 * over a minute, so only a transfer that has stopped is cut off, not a slow
 * one. A ref that origin doesn't have is an answer, so isn't retried
 */
export const gitFetch = (args: string, cwd: string) => {
  for (let attempt = 1; ; attempt++) {
    try {
      execSync(
        `git -c http.lowSpeedLimit=1 -c http.lowSpeedTime=60 fetch ${args}`,
        { cwd, stdio: "pipe", maxBuffer: 64 * 1024 * 1024 },
      );
      return;
    } catch (e) {
      const stderr = String((e as { stderr?: Buffer }).stderr ?? "").trim();
      const missing = /couldn't find remote ref|not our ref/i.test(stderr);
      if (missing || attempt >= fetchAttempts) throw e;
      console.warn(
        `[true-site-size] git fetch failed (attempt ${attempt}/${fetchAttempts}) - retrying: ${stderr}`,
      );
    }
  }
};
