import { runQuiet } from "./run.ts";

import type { StackedPr } from "./types.ts";

/** the fields read from github's pull request objects */
interface ApiPr {
  number: number;
  title: string;
  head: { ref: string; sha: string; repo: { full_name: string } | null };
  base: { ref: string };
}

/** every open PR in the repo */
const openPrs = async (apiUrl: string, repo: string, token: string) => {
  const perPage = 100;
  const prs: ApiPr[] = [];
  for (let page = 1; ; page++) {
    const res = await fetch(
      `${apiUrl}/repos/${repo}/pulls?state=open&per_page=${perPage}&page=${page}`,
      {
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/vnd.github+json",
        },
      },
    );
    if (!res.ok) {
      throw new Error(`listing pull requests failed: ${res.status} ${await res.text()}`);
    }
    const listed = (await res.json()) as ApiPr[];
    prs.push(...listed);
    if (listed.length < perPage) return prs;
  }
};

/**
 * the open PRs a PR is stacked on, lowest first: the one whose branch it
 * targets, the one whose branch that targets, and so on down. Read from the
 * branches rather than github's own stack objects, so a stack made by any tool
 * (or by hand) counts. Empty for a PR that isn't stacked
 */
export const prsBelow = async (
  baseRef: string,
  { apiUrl, repo, token }: { apiUrl: string; repo: string; token: string },
): Promise<StackedPr[]> => {
  const byBranch = new Map(
    (await openPrs(apiUrl, repo, token))
      // a fork's branch can share a name with the one targeted here
      .filter((pr) => pr.head.repo?.full_name === repo)
      .map((pr) => [pr.head.ref, pr]),
  );
  const below: StackedPr[] = [];
  let pr = byBranch.get(baseRef);
  while (pr) {
    // taken out as it's visited, so PRs targeting each other can't loop
    byBranch.delete(pr.head.ref);
    below.unshift({
      number: pr.number,
      title: pr.title,
      branch: pr.head.ref,
      headSha: pr.head.sha,
    });
    pr = byBranch.get(pr.base.ref);
  }
  return below;
};

/** a commit's parents, read from the raw commit because a shallow checkout
 *  hides them from git log */
const parentsOf = (workspace: string, commitish: string) => {
  const [headers = ""] = runQuiet(`git cat-file -p ${commitish}`, workspace).split("\n\n");
  return [...headers.matchAll(/^parent (\w+)$/gm)].map((m) => m[1]!);
};

/** the PR head that a merge commit brought in, or null for any other commit */
export const mergedHead = (workspace: string, sha: string): string | null => {
  const parents = parentsOf(workspace, sha);
  return parents.length === 2 ? parents[1]! : null;
};

/**
 * the commit github merged the PR's head into to make the merge commit that's
 * checked out, or null when something else is. Comparing against it leaves
 * only the PR's own changes. In a github stack it is itself the merge commit
 * of the PR below - the very commit that PR's run measured
 */
export const mergedOnto = (workspace: string, prHeadSha: string): string | null => {
  const parents = parentsOf(workspace, "HEAD");
  return parents.length === 2 && parents[1] === prHeadSha ? parents[0]! : null;
};
