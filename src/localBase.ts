import { runQuiet } from "./run.ts";

/** quoted for the shell: a ref typed on the command line is anyone's guess */
const quoted = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

const commitOf = (workspace: string, ref: string) => {
  try {
    return runQuiet(
      `git rev-parse --verify --quiet --end-of-options ${quoted(`${ref}^{commit}`)}`,
      workspace,
    );
  } catch {
    return null;
  }
};

/**
 * a base ref's commit as this repo has it. Nothing is fetched: the repo is a
 * developer's, where the action's bounded-depth fetch would cut the history
 * of a full clone short
 */
export const resolveLocalBase = (workspace: string, ref: string) =>
  commitOf(workspace, ref) ?? commitOf(workspace, `origin/${ref}`);

/** where HEAD left the default branch, so the comparison is this branch's own
 *  work, or null when that can't be told */
export const branchPoint = (workspace: string) => {
  const defaultBranch = [
    () => runQuiet("git symbolic-ref --quiet --short refs/remotes/origin/HEAD", workspace),
    () => "origin/main",
    () => "origin/master",
    () => "main",
    () => "master",
  ]
    .map((candidate) => {
      try {
        return candidate();
      } catch {
        return null;
      }
    })
    .find((ref) => ref !== null && commitOf(workspace, ref) !== null);
  if (!defaultBranch) return null;
  try {
    return {
      sha: runQuiet(`git merge-base HEAD ${quoted(defaultBranch)}`, workspace),
      label: `where this left ${defaultBranch}`,
    };
  } catch {
    return null;
  }
};
