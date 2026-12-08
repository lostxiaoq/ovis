/**
 * Side-by-side numbers for the screens that show herdr-core terminals, each against a fresh isolated core of the same
 * shape (two workspaces, one bash each). Prints one JSON document between BENCH-RESULT markers.
 *
 *   bun tui-hc/bench/bench.ts --hc <hc binary> --variant <name>=<entry.ts>[:tui] ...
 *
 * `:tui` passes `tui` as the entry's first argument (scripts/plugin.ts); the prototype takes none.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { coreFolder, IsolatedCore } from "../../scripts/test-hc.ts";
import { median, p95, startTerm, tree, usage, type Term } from "./term.ts";

const argv = process.argv.slice(2);
const hc = argv[argv.indexOf("--hc") + 1]!;
const variants = argv.flatMap((word, at) => (argv[at - 1] === "--variant" ? [word] : [])).map((spec) => {
  const [name, rest] = spec.split("=") as [string, string];
  const [entry, mode] = rest.split(":");
  return { name, entry: entry!, tui: mode === "tui" };
});
const STARTS = Number(process.env["BENCH_STARTS"] ?? 5);
const ECHOES = Number(process.env["BENCH_ECHOES"] ?? 40);
const SWITCHES = Number(process.env["BENCH_SWITCHES"] ?? 10);
const COLS = 120;
const ROWS = 32;
const claude = process.env["BENCH_CLAUDE"] ?? "";

/** each step is typed once the screen shows the list again (hc attach reads and drops what follows its detach key) */
type Steps = readonly string[];
type Keys = { open: string; toBeta: Steps; toAlpha: Steps; quit: Steps };
const TUI_KEYS: Keys = { open: "", toBeta: ["\x02w\x1b[B\r"], toAlpha: ["\x02w\x1b[A\r"], quit: ["\x02q"] };
const PROTO_KEYS: Keys = { open: "\r", toBeta: ["\x1c", "2"], toAlpha: ["\x1c", "1"], quit: ["\x1c", "q"] };
const LIST = (screen: string) => screen.includes("hc attach prototype");

async function press(term: Term, steps: Steps): Promise<void> {
  for (const [at, keys] of steps.entries()) {
    if (at > 0) await term.until(LIST, 5000, "the list again");
    term.type(keys);
  }
}

const round = (value: number) => Math.round(value * 10) / 10;
const stats = (values: number[]) => ({ median: round(median(values)), p95: round(p95(values)), n: values.length });

async function withCore<T>(work: (core: IsolatedCore, env: Record<string, string>, root: string) => Promise<T>): Promise<T> {
  const folder = coreFolder();
  const core = new IsolatedCore(hc, folder);
  // hc holds `hc send` for 60 s after a key typed into the terminal (draft_wait); the scenes type and send in turn
  mkdirSync(join(folder.env["XDG_CONFIG_HOME"]!, "herdr-core"), { recursive: true });
  writeFileSync(join(folder.env["XDG_CONFIG_HOME"]!, "herdr-core", "config.toml"), "draft_wait = 0\nnotes = false\n");
  await core.start();
  try {
    for (const [name, space, label, marker] of [["alpha", "ws1", "proj-a", "ALPHA"], ["beta", "ws2", "proj-b", "BETA"]] as const) {
      const made = await core.hc(["run", "--bg", "--name", name, "--label", `herdr.space=${space}`, "--label", `ovis.workspace=${label}`, "--cwd", folder.root, "env", "PS1=$ ", "bash", "--norc", "-i"]);
      if (made.exit !== 0) throw new Error(`hc run ${name}: ${made.err}`);
      await core.hc(["send", name, `echo ${marker}-SCREEN`]);
    }
    const env = {
      ...folder.env, TERM: "xterm-256color", COLORTERM: "truecolor", PORT: "1", TMPDIR: folder.root, HERDR_TEST_SESSION: `b${process.pid}`,
      HERDR_PLUGIN_CONFIG_DIR: `${folder.root}/pc`, HERDR_PLUGIN_STATE_DIR: `${folder.root}/ps`, OVIS_TUI_STATE_DIR: `${folder.root}/ts`, OVIS_HC_BIN: hc,
    };
    return await work(core, env, folder.root);
  } finally {
    const stop = await core.stop();
    if (stop.alive.length > 0) console.error(`core left alive: ${stop.alive.join(",")}`);
  }
}

const shown = (marker: string, other: string) => (screen: string) => screen.includes(`${marker}-SCREEN`) && !screen.includes(`${other}-SCREEN`);
const pane = (screen: string, tui: boolean) => (tui ? screen.split("\n").map((line) => line.replace(/^.*?│/, "")).join("\n") : screen);

async function quit(term: Term, keys: Keys): Promise<number | string> {
  await press(term, keys.quit).catch(() => {});
  const end = await Promise.race([term.exited, Bun.sleep(5000).then(() => "stuck" as const)]);
  if (end === "stuck") {
    const started = tree(term.pid);
    term.kill();
    await Promise.race([term.exited, Bun.sleep(3000)]);
    for (const pid of started.slice(1)) {
      try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ }
    }
  }
  return end;
}

async function runVariant(variant: (typeof variants)[number]) {
  const keys = variant.tui ? TUI_KEYS : PROTO_KEYS;
  const command = [process.execPath, variant.entry, ...(variant.tui ? ["tui"] : [])];
  const result: Record<string, unknown> = { name: variant.name };
  const captures: Record<string, string> = {};
  const problems: string[] = [];
  await withCore(async (core, env, root) => {
    const first: number[] = [];
    const content: number[] = [];
    const exits: (number | string)[] = [];
    for (let run = 0; run < STARTS; run++) {
      const term = startTerm(command, env, COLS, ROWS, root);
      const since = performance.now();
      first.push(await term.until((s) => s.includes("proj-b"), 20_000, "first screen", since));
      if (keys.open) term.type(keys.open);
      content.push(await term.until(shown("ALPHA", "BETA"), 10_000, "alpha's terminal", since));
      if (run === 0) captures["first"] = term.text();
      exits.push(await quit(term, keys));
    }
    result["startup_first_screen_ms"] = stats(first);
    result["startup_terminal_ms"] = stats(content);
    result["quit_exits"] = exits;

    const term = startTerm(command, env, COLS, ROWS, root);
    try {
      await term.until((s) => s.includes("proj-b"), 20_000, "first screen");
      if (keys.open) term.type(keys.open);
      await term.until(shown("ALPHA", "BETA"), 10_000, "alpha");
      await Bun.sleep(300);
      const scene = async (name: string, work: () => Promise<void>) => {
        try {
          await work();
        } catch (error) {
          problems.push(`${name}: ${String(error).slice(0, 600)}`);
          captures[`failure_${name}`] = term.text();
        }
      };

      await scene("echo", async () => {
      const echo: number[] = [];
      const letters = "zqxjkvbw";
      let typed = "";
      for (let at = 0; at < ECHOES; at++) {
        if (typed.length === 8) {
          term.type("\x15");
          const gone = typed;
          await term.until((s) => !s.includes(`$ ${gone}`), 5000, "line cleared");
          typed = "";
        }
        const letter = letters[at % letters.length]!;
        typed += letter;
        const want = `$ ${typed}`;
        const since = performance.now();
        term.type(letter);
        echo.push(await term.until((s) => s.includes(want), 5000, `echo of ${want}`, since));
        await Bun.sleep(20);
      }
      term.type("\x15");
      result["key_echo_ms"] = stats(echo);
      });

      await scene("switch", async () => {
      const toBeta: number[] = [];
      const toAlpha: number[] = [];
      for (let at = 0; at < SWITCHES; at++) {
        let since = performance.now();
        await press(term, keys.toBeta);
        toBeta.push(await term.until(shown("BETA", "ALPHA"), 10_000, "beta", since));
        if (at === 0) captures["switched_to_beta"] = term.text();
        await Bun.sleep(100);
        since = performance.now();
        await press(term, keys.toAlpha);
        toAlpha.push(await term.until(shown("ALPHA", "BETA"), 10_000, "alpha", since));
        await Bun.sleep(100);
      }
      result["switch_ms"] = stats([...toBeta, ...toAlpha]);
      });

      const window = async (seconds: number, during?: Promise<unknown>) => {
        const before = usage(tree(term.pid));
        const since = performance.now();
        await (during ?? Bun.sleep(seconds * 1000));
        const after = usage(tree(term.pid));
        const wall = (performance.now() - since) / 1000;
        return { cpu_pct: round(((after.cpu - before.cpu) / wall) * 100), rss_mb: round(after.rssKb / 1024), processes: after.seen, seconds: round(wall) };
      };
      await Bun.sleep(1000);
      result["idle"] = await window(10);

      await scene("stream", async () => {
      const streamed = term.until((s) => s.includes("STREAM-END-OK"), 30_000, "stream end");
      await core.hc(["send", "alpha", `python3 -c 'import time,sys
for i in range(2000): sys.stdout.write("\\x1b[3%dmstream line %05d %s\\x1b[0m\\n" % (i%7+1, i, "=" * 60)); sys.stdout.flush(); time.sleep(0.005)
print("STREAM"+"-END-"+"OK")'`]);
      result["streaming"] = await window(0, streamed);
      });

      await scene("flood", async () => {
      const since = performance.now();
      const flooded = term.until((s) => s.includes("FLOOD-DONE"), 60_000, "flood end", since);
      await core.hc(["send", "alpha", `seq 1 200000; echo FL""OOD-DONE`]);
      const flood = await window(0, flooded);
      result["flood_200k_lines"] = { ...flood, ms: round(performance.now() - since) };
      });

      await scene("pattern", async () => {
      await core.hc(["send", "alpha", `clear; printf '\\e[38;2;255;128;0mTRUECOL\\e[0m \\e[38;5;196mC256\\e[0m \\e[1mBOLD\\e[0m 한글 漢字 😀 é ok|\\n'`]);
      await term.until((s) => s.includes("TRUECOL C256"), 10_000, "pattern");
      const screen = term.text().split("\n");
      const row = screen.findIndex((line) => line.includes("TRUECOL C256"));
      const runs = row >= 0 ? term.runs(row) : [];
      const colorOf = (word: string) => runs.find((run) => run.cells.map((cell) => cell.text).join("").includes(word))?.fg ?? null;
      result["fidelity"] = {
        wide_text_exact: row >= 0 && screen[row]!.includes("한글 漢字 😀 é ok|"),
        truecolor_fg: colorOf("TRUECOL"),
        color256_fg: colorOf("C256"),
        row: row >= 0 ? screen[row] : null,
      };
      captures["pattern"] = term.text();
      });

      const compareWithCore = async (label: string) => {
        const truth = (await core.hc(["read", "alpha"])).out.split("\n").map((line) => line.trimEnd()).filter((line) => line.trim().length > 3).slice(-(ROWS - 4));
        const mine = pane(term.text(), variant.tui);
        const matched = truth.filter((line) => mine.includes(line.trim())).length;
        captures[label] = term.text();
        return { core_lines: truth.length, shown_in_client: matched, ratio: truth.length ? round(matched / truth.length) : null };
      };
      await scene("htop", async () => {
      await core.hc(["send", "alpha", "clear; htop"]);
      await term.until((s) => /F10Quit|Quit/.test(s), 10_000, "htop");
      await Bun.sleep(2500);
      result["htop"] = await compareWithCore("htop");
      term.type("q");
      await term.until((s) => !/F10Quit/.test(s), 5000, "htop gone");
      });

      await scene("vim", async () => {
      await core.hc(["send", "alpha", "clear; vim -u NONE -N"]);
      await term.until((s) => s.includes("~"), 10_000, "vim");
      term.type("iwritten in vim 한글 ok\x1b");
      const vimTyped = await term.until((s) => s.includes("written in vim 한글 ok"), 5000, "vim text").then(() => true, () => false);
      result["vim"] = { typed_text_shown: vimTyped, ...(await compareWithCore("vim")) };
      term.type(":q!\r");
      await term.until((s) => !s.includes("written in vim"), 5000, "vim gone");
      });

      if (claude) await scene("claude", async () => {
        await core.hc(["send", "alpha", `clear; ${claude}`]);
        const up = await term.until((s) => /Claude Code|theme|Welcome/i.test(s), 30_000, "claude").then(() => true, () => false);
        await Bun.sleep(3000);
        result["claude_code"] = { started: up, ...(await compareWithCore("claude_code")) };
        term.type("\x03");
        await Bun.sleep(300);
        term.type("\x03");
        await Bun.sleep(1000);
      });

      await scene("resize", async () => {
      const sizes: Record<string, string> = {};
      for (const [cols, rows] of [[140, 40], [80, 24], [COLS, ROWS]] as const) {
        term.resize(cols, rows);
        await Bun.sleep(800);
        await core.hc(["send", "alpha", `clear; echo SIZE${cols}-$(stty size | tr ' ' x)-END`]);
        const pattern = new RegExp(`SIZE${cols}-(\\d+x\\d+)-END`);
        await term.until((s) => pattern.test(s), 5000, `size line at ${cols}x${rows}`).catch(() => problems.push(`no size line at ${cols}x${rows}`));
        sizes[`${cols}x${rows}`] = pattern.exec(term.text())?.[1] ?? "not shown";
        captures[`resize_${cols}x${rows}`] = term.text();
      }
      result["pane_size_after_resize"] = sizes;
      });
      result["bytes_written_by_client"] = term.bytes();
    } catch (error) {
      problems.push(String(error).slice(0, 1500));
      captures["failure"] = term.text();
    } finally {
      result["exit"] = await quit(term, keys);
    }
  });
  result["problems"] = problems;
  result["captures"] = captures;
  return result;
}

const results = [];
for (const variant of variants) {
  console.error(`bench: ${variant.name}`);
  results.push(await runVariant(variant));
}
console.log(`BENCH-RESULT-BEGIN\n${JSON.stringify({ at: new Date().toISOString(), host: (await Bun.$`hostname`.text()).trim(), cpus: navigator.hardwareConcurrency, bun: Bun.version, results })}\nBENCH-RESULT-END`);
