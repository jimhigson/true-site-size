import { formatBytes } from "./formatBytes.ts";

import type { JourneyStep, LimitCheck, RowResult } from "./types.ts";

/**
 * throw on a `maxBytes` that could never fail anything - not a number, or on a
 * step that has no size - before a build is spent on it
 */
export const assertLimitsValid = (steps: JourneyStep[]) => {
  for (const step of steps) {
    if (step.maxBytes === undefined) continue;
    const where = JSON.stringify(step);
    if (step.row === undefined && step.startAgain === undefined) {
      throw new Error(`maxBytes only applies to a row or startAgain step: ${where}`);
    }
    if (!Number.isFinite(step.maxBytes) || step.maxBytes < 0) {
      throw new Error(`maxBytes must be a number of bytes: ${where}`);
    }
  }
};

/**
 * head's measurements against each `maxBytes` in the journey: a row's against
 * its own bytes, a `startAgain`'s against its visit's total. Worked from the
 * steps rather than the results, since a visit stops at its first failed row
 * and the rows after it are missing from the results altogether - a limit on
 * one of those has to come out unmeasured, not go unchecked
 */
export const checkLimits = (
  /** the steps head was measured with (without any its `since` skipped) */
  steps: JourneyStep[],
  head: RowResult[],
): LimitCheck[] => {
  // visits are split as measure() splits them: a startAgain with no steps
  // since the last one renames that visit rather than opening another
  interface Visit {
    start?: JourneyStep;
    empty: boolean;
    rows: JourneyStep[];
  }
  const visits: Visit[] = [{ empty: true, rows: [] }];
  for (const step of steps) {
    const current = visits.at(-1)!;
    if (step.startAgain !== undefined) {
      if (current.empty) current.start = step;
      else visits.push({ start: step, empty: true, rows: [] });
      continue;
    }
    current.empty = false;
    if (step.row !== undefined) current.rows.push(step);
  }

  return visits
    .filter((v) => !v.empty)
    .flatMap(({ start, rows }, vi) => {
      const firstIndex = head.findIndex((r) => (r.visit ?? 0) === vi);
      const measured = head.filter((r) => (r.visit ?? 0) === vi);
      const sizes = rows.map((_, i) => measured[i]?.bytes ?? null);
      const checks = rows.flatMap((step, i): LimitCheck[] =>
        step.maxBytes === undefined ?
          []
        : [
            {
              name: step.row!,
              of: "row",
              maxBytes: step.maxBytes,
              bytes: sizes[i]!,
              headIndex: measured[i] ? firstIndex + i : null,
            },
          ],
      );
      if (start?.maxBytes !== undefined && rows.length > 0) {
        checks.push({
          name:
            typeof start.startAgain === "string" ?
              `total (${start.startAgain})`
            : "total",
          of: "visit",
          maxBytes: start.maxBytes,
          bytes: sizes.reduce<number | null>(
            (a, b) => (a === null || b === null ? null : a + b),
            0,
          ),
          headIndex: measured.length ? firstIndex + measured.length - 1 : null,
        });
      }
      return checks;
    });
};

/** over its limit, or not known to be within it */
export const limitFailed = ({ bytes, maxBytes }: LimitCheck) =>
  bytes === null || bytes > maxBytes;

/** how a size stands against its limit, eg "1.2 kB over the 300.0 kB limit" */
export const limitStanding = ({ bytes, maxBytes }: LimitCheck) => {
  const limit = `the ${formatBytes(maxBytes)} limit`;
  if (bytes === null) return `not measured, so not known to be within ${limit}`;
  if (bytes === maxBytes) return `exactly at ${limit}`;
  return `${formatBytes(Math.abs(maxBytes - bytes))} ${bytes > maxBytes ? "over" : "under"} ${limit}`;
};
