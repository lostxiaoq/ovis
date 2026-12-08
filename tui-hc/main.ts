/**
 * Experiment (branch exp/tui-hc-attach): `ovis tui` with hc drawing the terminal. This screen keeps only the chrome,
 * a list of workspaces, their panes and the agents, read through the same core link and world model as tui/. Enter
 * hands the whole terminal to `hc attach <pane>`; hc's detach key (ctrl+\) brings the list back.
 *
 *   bun tui-hc/main.ts [--session NAME]
 */
import { coreSocket } from "../server/herdr-core/core-socket.ts";
import { openLink } from "../tui/core/link.ts";
import { CoreWorld } from "../tui/core/world.ts";
import { parseArgs, targetEnv, USAGE } from "../tui/start.ts";

const args = parseArgs(process.argv.slice(2));
if (args.kind !== "run") {
  process.stdout.write(`${USAGE.replace("ovis tui", "bun tui-hc/main.ts")}\nEnter attaches with hc; ctrl+\\ comes back to the list.\n`);
  process.exit(args.kind === "bad" ? 2 : 0);
}
const env = targetEnv(process.env, args.session);
const target = coreSocket({ env });
const hcBin = process.env["OVIS_HC_BIN"] || "hc";
const childEnv = Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));

interface Row { readonly address: string; readonly line: string }

const world = new CoreWorld(() => performance.now());
let linkWord = "connecting";
let selected = 0;
let rows: Row[] = [];
let last: string | null = null;
let attached = false;

const link = openLink({
  socket: target.path,
  now: () => performance.now(),
  model: world.model,
  notify: (notice) => {
    if (notice.type === "state") {
      linkWord = notice.state.kind.toLowerCase();
      world.notice(notice);
      if (notice.state.kind === "Online") void link.hello().then((info) => world.setVersion(info.version), () => {});
    } else {
      world.notice(notice);
    }
    readCore();
    draw();
    arm();
  },
});

function readCore(): void {
  if (link.state.kind !== "Online") return;
  const read = world.nextRead();
  if (!read) return;
  const answered = (terminals: readonly unknown[] | null) => {
    world.answer(read, terminals);
    readCore();
    draw();
  };
  link.call(read.method, read.params).then((result) => answered(result.terminals), () => answered(null));
}

let timer: ReturnType<typeof setTimeout> | undefined;
function arm(): void {
  clearTimeout(timer);
  const due = [...link.deadlines().values(), world.readDeadline()].filter((at): at is number => at !== undefined);
  if (due.length === 0) return;
  timer = setTimeout(() => { link.fire(); readCore(); arm(); }, Math.max(0, Math.min(...due) - performance.now()));
}

const DOT: Record<string, string> = { working: "\x1b[33m●", blocked: "\x1b[31m●", done: "\x1b[32m●", idle: "\x1b[2m○" };
const dot = (status: string) => `${DOT[status] ?? "\x1b[2m·"}\x1b[0m`;
const fit = (text: string, width: number) => (Bun.stringWidth(text) > width ? Bun.sliceAnsi(text, 0, Math.max(0, width - 1)) + "…" : text);

function buildRows(): Row[] {
  const view = world.view();
  const found: Row[] = [];
  const pane = (id: string, indent: string) => {
    const summary = view.panes.get(id);
    const name = summary?.label || summary?.title || id;
    const agent = summary?.agent ? `  \x1b[36m${summary.agent}\x1b[0m` : "";
    found.push({ address: id, line: `${indent}${dot(summary?.status ?? "unknown")} ${name}${agent}  \x1b[2m${summary?.folder ?? ""} ${id}\x1b[0m` });
  };
  for (const workspace of view.world.workspaces) {
    found.push({ address: "", line: `\x1b[1m${workspace.name}\x1b[0m${workspace.branch ? `  \x1b[2m${workspace.branch}\x1b[0m` : ""}` });
    for (const tab of workspace.tabs) for (const node of tab.panes) pane(node.id, tab.panes.length > 1 || workspace.tabs.length > 1 ? `  ${tab.name} ` : "  ");
  }
  if (view.agents.length > 0) {
    found.push({ address: "", line: "" }, { address: "", line: "\x1b[1mAgents\x1b[0m" });
    for (const agent of view.agents) found.push({ address: agent.paneId, line: `  ${dot(agent.status)} ${agent.name}  \x1b[2m${agent.workspace}\x1b[0m` });
  }
  return found;
}

function draw(): void {
  if (attached) return;
  const cols = process.stdout.columns || 80;
  const height = process.stdout.rows || 24;
  rows = buildRows();
  const pickable = rows.map((row, index) => (row.address ? index : -1)).filter((index) => index >= 0);
  if (!pickable.includes(selected)) selected = pickable[0] ?? 0;
  const out: string[] = ["\x1b[?2026h\x1b[H\x1b[2J"];
  out.push(fit(`\x1b[7m ovis tui · hc attach prototype · session ${target.session} · ${linkWord} \x1b[0m`, cols), "\r\n");
  const room = height - 3;
  const top = Math.max(0, Math.min(selected - Math.floor(room / 2), rows.length - room));
  for (const [index, row] of rows.slice(top, top + room).entries()) {
    const at = top + index;
    out.push(at === selected ? `\x1b[7m${fit(row.line.replace(/\x1b\[0m/g, "\x1b[0m\x1b[7m"), cols)}\x1b[0m` : fit(row.line, cols), "\r\n");
  }
  out.push(`\x1b[${height};1H\x1b[2m${fit("↑/↓ move · enter open · tab last · ctrl+\\ back to this list · q quit", cols)}\x1b[0m\x1b[?2026l`);
  process.stdout.write(out.join(""));
}

function move(by: number): void {
  const pickable = rows.map((row, index) => (row.address ? index : -1)).filter((index) => index >= 0);
  const at = pickable.indexOf(selected);
  selected = pickable[Math.max(0, Math.min(pickable.length - 1, at + by))] ?? selected;
  draw();
}

const ENTER_SCREEN = "\x1b[?1049h\x1b[?25l";
const LEAVE_SCREEN = "\x1b[?25h\x1b[?1049l";

async function open(address: string): Promise<void> {
  attached = true;
  process.stdin.off("data", onKey);
  process.stdin.setRawMode(false);
  process.stdin.pause();
  process.stdout.write(LEAVE_SCREEN);
  const child = Bun.spawn([hcBin, "attach", address], { env: childEnv, stdio: ["inherit", "inherit", "inherit"] });
  await child.exited;
  last = address;
  attached = false;
  process.stdout.write(ENTER_SCREEN);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on("data", onKey);
  draw();
}

async function quit(code: number): Promise<never> {
  process.stdout.write(LEAVE_SCREEN);
  process.stdin.setRawMode(false);
  clearTimeout(timer);
  await link.close().catch(() => {});
  process.exit(code);
}

function onKey(data: Buffer): void {
  for (const key of data.toString("latin1").match(/\x1b\[[0-9;]*[A-Za-z~]|\x1bO.|[\s\S]/g) ?? []) {
    if (attached) return;
    press(key);
  }
}

function press(key: string): void {
  if (key === "q" || key === "\x03") void quit(0);
  else if (key === "\x1b[A" || key === "k") move(-1);
  else if (key === "\x1b[B" || key === "j") move(1);
  else if (key === "\r" && rows[selected]?.address) void open(rows[selected]!.address);
  else if (key === "\t" && last) void open(last);
  else if (/^[1-9]$/.test(key)) {
    const pick = rows.filter((row) => row.address)[Number(key) - 1];
    if (pick) void open(pick.address);
  }
}

process.stdout.on("resize", draw);
process.on("SIGTERM", () => void quit(143));
process.stdout.write(ENTER_SCREEN);
process.stdin.setRawMode(true);
process.stdin.on("data", onKey);
link.connect();
draw();
