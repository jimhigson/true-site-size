import { formatBytes } from "./formatBytes.ts";
import { limitFailed, limitStanding } from "./limits.ts";

import type { BaseRef, DiskSizes, LimitCheck, RowResult } from "./types.ts";

/** how many changed files are listed per row and base */
const filesShown = 8;

/** the report for a terminal: sizes against each base, then the files that
 *  changed them. The comment says more, but only reads well once rendered */
export const formatText = (
  head: RowResult[],
  bases: BaseRef[],
  {
    headDisk,
    limits,
    stripHash,
    minimumChangeThreshold,
    spreadToleranceBytes,
  }: {
    headDisk: DiskSizes | null;
    limits: LimitCheck[];
    stripHash: string;
    minimumChangeThreshold: number;
    spreadToleranceBytes: number;
  },
) => {
  const delta = (h: number, b: number) => {
    const d = h - b;
    if (d === 0 || Math.abs(d) < minimumChangeThreshold) return "no change";
    const sign = d > 0 ? "+" : "-";
    const pct = b === 0 ? "" : ` (${sign}${Math.abs((d / b) * 100).toFixed(1)}%)`;
    return `${sign}${formatBytes(Math.abs(d))}${pct}`;
  };
  const sizeIn = (b: BaseRef, name: string) =>
    b.results?.find((r) => r.name === name)?.bytes ?? null;
  const sum = (sizes: (number | null)[]) =>
    sizes.reduce<number | null>(
      (a, s) => (a === null || s === null ? null : a + s),
      0,
    );
  const line = (
    label: string,
    size: number | null,
    inBase: (b: BaseRef) => number | null,
  ) => [
    label,
    formatBytes(size),
    ...bases.map((b) => {
      const was = inBase(b);
      return size === null || was === null ? "—" : delta(size, was);
    }),
  ];

  const table = [["", "size", ...bases.map((b) => `vs ${b.ref}`)]];
  for (const visit of new Set(head.map((r) => r.visit ?? 0))) {
    const rows = head.filter((r) => (r.visit ?? 0) === visit);
    for (const r of rows) {
      table.push(line(r.name, r.bytes ?? null, (b) => sizeIn(b, r.name)));
    }
    if (rows.length > 1) {
      const name = rows[0]!.visitName;
      table.push(
        line(
          `total${name ? ` (${name})` : ""}`,
          sum(rows.map((r) => r.bytes ?? null)),
          (b) => sum(rows.map((r) => sizeIn(b, r.name))),
        ),
      );
    }
  }
  if (headDisk) {
    table.push(line("built size on disk", headDisk.total, (b) => b.disk?.total ?? null));
  }
  const widths = table[0]!.map((_, c) => Math.max(...table.map((r) => r[c]!.length)));
  const lines = table.map((r) =>
    r.map((cell, c) => cell.padEnd(widths[c]!)).join("   ").trimEnd(),
  );

  for (const r of head.filter((h) => h.error)) {
    lines.push("", `! ${r.name} could not be measured: ${r.error}`);
  }
  for (const b of bases.filter((base) => !base.results)) {
    lines.push("", `! ${b.ref} could not be measured: ${b.error ?? "unknown"}`);
  }
  const spread = Math.max(0, ...head.map((h) => h.bytesSpread ?? 0));
  if (spread > spreadToleranceBytes) {
    lines.push("", `! repeat runs differed by ${formatBytes(spread)} - don't trust small changes`);
  }
  if (limits.length) {
    lines.push(
      "",
      ...limits.map((l) => `${limitFailed(l) ? "! " : ""}${l.name}: ${limitStanding(l)}`),
    );
  }

  const strip = stripHash ? new RegExp(stripHash, "g") : null;
  const filesOf = (r: RowResult | undefined) => {
    const files = new Map<string, number>();
    for (const { url, bytes, ignored } of r?.requestLog ?? []) {
      if (ignored) continue;
      const path = url.startsWith("blob:") ? "(blob)" : new URL(url).pathname;
      const file = strip ? path.replace(strip, ".") : path;
      files.set(file, (files.get(file) ?? 0) + bytes);
    }
    return files;
  };
  for (const b of bases) {
    for (const r of head) {
      const was = b.results?.find((x) => x.name === r.name);
      if (r.error || !was || was.error) continue;
      const now = filesOf(r);
      const then = filesOf(was);
      const changed = [...new Set([...now.keys(), ...then.keys()])]
        .map((f) => ({ f, h: now.get(f), b: then.get(f) }))
        .map((x) => ({ ...x, d: (x.h ?? 0) - (x.b ?? 0) }))
        .filter(({ d }) => d !== 0 && Math.abs(d) >= minimumChangeThreshold)
        .sort((x, y) => Math.abs(y.d) - Math.abs(x.d));
      if (!changed.length) continue;
      lines.push("", `${r.name}, files changed vs ${b.ref}:`);
      for (const { f, h, b: bb, d } of changed.slice(0, filesShown)) {
        const note = bb === undefined ? " (new)" : h === undefined ? " (gone)" : "";
        lines.push(`  ${`${d > 0 ? "+" : "-"}${formatBytes(Math.abs(d))}`.padStart(10)}  ${f}${note}`);
      }
      if (changed.length > filesShown) {
        lines.push(`  ...and ${changed.length - filesShown} more`);
      }
    }
  }
  return lines.join("\n");
};
