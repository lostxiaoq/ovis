/**
 * A terminal for the benchmark: a program on a pseudo-terminal of Bun's own, its output fed into the same
 * libghostty-vt engine the screen uses, and the engine's replies (DA1, cursor and size reports, colour queries)
 * written back as a real terminal would. The screen text is what a user would see.
 */
import { join } from "node:path";
import { GhosttyEngine, GhosttyModule, type GhosttyRun } from "../../shared/ghostty/engine.ts";

const WASM = join(import.meta.dir, "..", "..", "shared", "ghostty", "ghostty-vt.wasm");
const wasm = new WebAssembly.Module(await Bun.file(WASM).arrayBuffer());
const CELL_W = 9;
const CELL_H = 18;

export interface Term {
  readonly pid: number;
  readonly exited: Promise<number>;
  /** the visible screen, one line a row, trailing blanks cut */
  text(): string;
  /** the styled runs of one row */
  runs(y: number): GhosttyRun[];
  /** total bytes the program wrote */
  bytes(): number;
  type(text: string): void;
  resize(cols: number, rows: number): void;
  /** resolves with ms since `since` once the screen satisfies `test`; rejects after `ms` */
  until(test: (screen: string) => boolean, ms: number, what: string, since?: number): Promise<number>;
  kill(): void;
  readonly size: { cols: number; rows: number };
}

export function startTerm(argv: string[], env: Record<string, string>, cols: number, rows: number, cwd?: string): Term {
  const module = new GhosttyModule(new WebAssembly.Instance(wasm, {}));
  const size = { cols, rows };
  let total = 0;
  let dirty = true;
  let cached = "";
  const waiters = new Set<() => void>();
  const engine: GhosttyEngine = new GhosttyEngine(module, cols, rows, {
    widths: "core",
    images: false,
    scrollbackLines: 1000,
    events: { onReply: (bytes) => { proc.terminal?.write(bytes); } },
  });
  engine.setColors({ foreground: [220, 220, 220], background: [16, 16, 16], cursor: [220, 220, 220], palette: [] });
  engine.resize(cols, rows, CELL_W, CELL_H);
  const proc = Bun.spawn(argv, {
    env,
    cwd,
    terminal: {
      cols,
      rows,
      data(_t, data) {
        total += data.byteLength;
        engine.write(data);
        dirty = true;
        for (const wake of [...waiters]) wake();
      },
    },
  });
  const text = () => {
    if (!dirty) return cached;
    const lines: string[] = Array.from({ length: size.rows }, () => "");
    engine.frameAll((y, runs) => { lines[y] = runs.flatMap((run) => run.cells.map((cell) => cell.text)).join("").trimEnd(); });
    cached = lines.join("\n");
    dirty = false;
    return cached;
  };
  return {
    pid: proc.pid,
    exited: proc.exited,
    size,
    text,
    runs: (y) => {
      let found: GhosttyRun[] = [];
      engine.frameAll((row, runs) => { if (row === y) found = runs.map((run) => ({ ...run, cells: [...run.cells] })); });
      return found;
    },
    bytes: () => total,
    type: (text) => { proc.terminal!.write(text); },
    resize: (c, r) => {
      size.cols = c;
      size.rows = r;
      engine.resize(c, r, CELL_W, CELL_H);
      proc.terminal!.resize(c, r);
      dirty = true;
    },
    until: (test, ms, what, since = performance.now()) => new Promise<number>((resolve, reject) => {
      const check = () => {
        if (test(text())) {
          cleanup();
          resolve(performance.now() - since);
        }
      };
      const timer = setTimeout(() => { cleanup(); reject(new Error(`timeout ${ms} ms waiting for ${what}; screen:\n${text()}`)); }, ms);
      const cleanup = () => { clearTimeout(timer); waiters.delete(check); };
      waiters.add(check);
      check();
    }),
    kill: () => { proc.kill("SIGTERM"); },
  };
}

/** Every process under `root` (itself included), from /proc. */
export function tree(root: number): number[] {
  const children = new Map<number, number[]>();
  for (const name of new Bun.Glob("[0-9]*").scanSync({ cwd: "/proc", onlyFiles: false })) {
    try {
      const stat = require("node:fs").readFileSync(`/proc/${name}/stat`, "utf8") as string;
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      const list = children.get(ppid) ?? [];
      list.push(Number(name));
      children.set(ppid, list);
    } catch { /* gone */ }
  }
  const out: number[] = [];
  const walk = (pid: number) => { out.push(pid); for (const child of children.get(pid) ?? []) walk(child); };
  walk(root);
  return out;
}

const TICK = 100; // USER_HZ on Linux

/** CPU seconds (user+system) and RSS kB of each pid, read once. */
export function usage(pids: readonly number[]): { cpu: number; rssKb: number; seen: number } {
  const fs = require("node:fs");
  let cpu = 0;
  let rssKb = 0;
  let seen = 0;
  for (const pid of pids) {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8") as string;
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      cpu += (Number(fields[11]) + Number(fields[12])) / TICK;
      const status = fs.readFileSync(`/proc/${pid}/status`, "utf8") as string;
      rssKb += Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0);
      seen++;
    } catch { /* gone */ }
  }
  return { cpu, rssKb, seen };
}

export const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length === 0 ? NaN : sorted[Math.floor(sorted.length / 2)]!;
};
export const p95 = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length === 0 ? NaN : sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]!;
};
