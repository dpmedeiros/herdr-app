// What a working Claude Code subagent row shows under its name: its live activity, taken from the tail of the
// subagent's transcript (~/.claude*/projects/<project>/<session>/subagents/agent-<id>.jsonl). Both mods that draw
// helper rows (the sidebar's AgentList and the Agents mod) behave the same, so the cases are written once here, and
// each test file mounts its mod through a `Mount` and calls defineActivityTests().
//
// The cases run the real shell against a throwaway HOME, so they know nothing of the lookup's arguments or output:
// whatever the mod runs through exec() must end up in the right row. What they rely on, from the contract:
//   - the mod registers `cx.timer.every(4000, ...)`;
//   - an exec is `exec(cmd, args, { on: machine, timeout })`, `on` null for this computer;
//   - rows are what the test files' element() records: { id, children, calls: [method, ...args][] };
//   - the view is redrawn (cx.notify()) after a tick only when the tick added, changed or removed a phrase;
//   - what a gone subagent left behind goes: its phrase when its record is gone from `terminals()`, and its files'
//     whereabouts too when its whole terminal is. A tick asks about the subagents `terminals()` holds when it fires,
//     not about those the last render saw.
import { expect, test } from "bun:test";
import { execFile, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { appendFile, chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// The cases run the real shell against throwaway folders: where there is no `sh`, they are skipped, not failed.
const HAS_SH = spawnSync("sh", ["-c", "true"]).status === 0;

function unreadable(file: string) {
  try {
    readFileSync(file);
    return false;
  } catch {
    return true;
  }
}

// Whether a file at mode 000 is out of its owner's reach here: not so for root, nor on Windows, whose modes do nothing.
function modesHide() {
  if (process.platform === "win32" || process.getuid?.() === 0) {
    return false;
  }
  const dir = mkdtempSync(join(tmpdir(), "herdr-mode-"));
  try {
    const file = join(dir, "probe");
    writeFileSync(file, "x");
    chmodSync(file, 0o000);
    return unreadable(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const MODES_HIDE = modesHide();

export type Exec = (cmd: string, args: string[], opts?: { on?: string | null; timeout?: number }) => Promise<{ stdout: string }>;
export type Win = { visible: boolean } | null;
export type Term = { address: string; app: string; records?: Record<string, Record<string, unknown>> };

// A mod mounted by a test file, as far as the cases drive it.
export type Mounted = {
  timers(): number[]; // the periods the mod passed to cx.timer.every
  calls: unknown[][]; // every exec call: the meta lookups and the activity lookups alike
  notifies(): number; // how often a task called cx.notify()
  lookup(): Promise<void>; // runs the meta lookups a render spawned, as the app does in the background
  lookupAnyway(): Promise<unknown[]>; // the same, but what a lookup threw is handed back, as the app only logs it
  fire(): Promise<void>; // fires the 4000 ms timer once and lets what it started begin; throws when there is none
  settle(): Promise<void>; // waits for every exec and task started so far; throws what a task threw
  rows(): Map<string, any>; // renders again: the helper rows by record address ("t1#a111..."), in render order
};
export type Mount = (opts: { terms: Term[]; exec: Exec; window: () => Win }) => Mounted;

// Distinct values, so that a case can tell which colour a line asked for.
export const THEME = {
  foreground: "FG", muted: "MUTED", dim: "DIM", selected: "SEL", hover: "HOVER", input: "INPUT", border: "BORDER",
  chrome: "CHROME", raised: "RAISED", working: "WORKING", blocked: "BLOCKED", idle: "IDLE", done: "DONE",
};

export async function flush() {
  for (let i = 0; i < 3; i++) {
    await new Promise(resolve => setTimeout(resolve, 0));
  }
}

// The cx and exec a mod is mounted with, and the clock that drives it. Tasks a render spawns (the meta lookups) wait
// for lookup(), as in the existing tests. The timer's callback gets a cx whose tasks start at once, so that fire()
// has begun the whole tick when it returns.
export function driver(exec: Exec) {
  const calls: unknown[][] = [];
  const timers: { ms: number; fn: (cx: any) => unknown }[] = [];
  const queued: ((cx: any) => Promise<void>)[] = [];
  const started = new Set<number>();
  const running: Promise<unknown>[] = [];
  const execs: Promise<unknown>[] = [];
  const errors: unknown[] = [];
  let notified = 0;
  const base = {
    notify() { notified++; },
    sleep: async () => {},
    timer: { every(ms: number, fn: (cx: any) => unknown) { timers.push({ ms, fn }); }, after() {} },
  };
  const cx = { ...base, spawn(body: (cx: any) => Promise<void>) { queued.push(body); } };
  function guard(start: () => unknown) {
    return new Promise(resolve => resolve(start())).catch(error => { errors.push(error); });
  }
  const tickCx: any = { ...base, spawn(body: (cx: any) => Promise<void>) { running.push(guard(() => body(tickCx))); } };
  function counted(...args: unknown[]) {
    calls.push(args);
    const result = (exec as any)(...args);
    execs.push(Promise.resolve(result).then(() => {}, () => {}));
    return result;
  }
  async function lookupAnyway() {
    const thrown: unknown[] = [];
    for (let i = 0; i < queued.length; i++) {
      if (!started.has(i)) {
        started.add(i);
        try {
          await queued[i](cx);
        } catch (error) {
          thrown.push(error);
        }
      }
    }
    return thrown;
  }
  async function lookup() {
    const thrown = await lookupAnyway();
    if (thrown.length) {
      throw thrown[0];
    }
  }
  async function fire() {
    const ticks = timers.filter(timer => timer.ms === 4000);
    if (!ticks.length) throw new Error("the mod registered no cx.timer.every(4000, ...)");
    for (const tick of ticks) {
      running.push(guard(() => tick.fn(tickCx)));
    }
    await flush();
  }
  async function settle() {
    for (let seen = -1; seen !== execs.length + running.length; ) {
      seen = execs.length + running.length;
      await Promise.all([...execs, ...running]);
      await flush();
    }
    if (errors.length) {
      throw errors.shift();
    }
  }
  const api = {
    timers: () => timers.map(timer => timer.ms), calls, notifies: () => notified, lookup, lookupAnyway, fire, settle,
  };
  return { cx, exec: counted as Exec, api };
}

// ---- The transcript lines, as Claude Code writes them: one content block per line.

const envelope = {
  parentUuid: "7c1d9e", isSidechain: true, agentId: "a1111111111111111", requestId: "req_01Ab", uuid: "e2f3a4",
  timestamp: "2026-05-01T10:00:00.000Z",
};

function assistantMessage(content: object[]) {
  return {
    id: "msg_01Abc", type: "message", role: "assistant", model: "claude-sonnet-4-5", content, stop_reason: null,
    usage: { input_tokens: 3, output_tokens: 41 },
  };
}

// `typeLast` puts the top-level type behind the message: the key order varies.
function assistantObject(content: object[], typeLast = false) {
  const message = assistantMessage(content);
  return typeLast ? { ...envelope, message, type: "assistant" } : { ...envelope, type: "assistant", message };
}

function assistant(content: object[], typeLast = false) {
  return JSON.stringify(assistantObject(content, typeLast));
}

function call(name: string, input: object, more: object = {}) {
  return { type: "tool_use", id: "toolu_01XyZ", name, input, ...more };
}

function tool(name: string, input: object) {
  return assistant([call(name, input)]);
}

function read(path: string) {
  return tool("Read", { file_path: path });
}

function said(text: string) {
  return assistant([{ type: "text", text }]);
}

function result(content: unknown) {
  const block = { type: "tool_result", tool_use_id: "toolu_01XyZ", content };
  return JSON.stringify({ ...envelope, type: "user", message: { role: "user", content: [block] } });
}

function lines(...all: string[]) {
  return all.join("\n") + "\n";
}

// Tool results that hold nothing, about 1.2 KB a line, as much as the case needs.
const PAD_LINE = result("p".repeat(900)) + "\n";

function pad(bytes: number) {
  return PAD_LINE.repeat(Math.ceil(bytes / PAD_LINE.length));
}

// ---- The fixture: a throwaway HOME per machine, laid out like Claude Code's folders.

const SESSION = ".claude/projects/-work/s1";
const EARLIER = ".claude/projects/-work/earlier";
const OTHER_CONFIG = ".claudew/projects/-other/s2";
const A = "a" + "1".repeat(16), B = "a" + "2".repeat(16), C = "a" + "3".repeat(16), D = "a" + "4".repeat(16);
const CONTROL_ID = "a" + "c".repeat(16);
const DIRECTORY = Symbol("directory");
const SECRET = "SEKRET";

type Sub = {
  id: string;
  at?: string; // the terminal that holds its record: "t1" unless said
  state?: string; // its record's state: "working" unless said
  title?: string | null; // its record's title, which names the row; null: none, the meta file's description names it
  record?: boolean; // false: its files are there and its record is not, as for a subagent Claude Code dropped
  folder?: string; // where its files sit under HOME
  meta?: object | string | null; // its meta file; null: none
  log?: string | typeof DIRECTORY; // its transcript; undefined: none
};

function machineOf(address: string) {
  return address.includes("/") ? address.split("/")[0] : "";
}

function nameOf(sub: Sub) {
  if (sub.title !== null) {
    return sub.title ?? `Sub ${sub.id[1]}`;
  }
  return sub.meta === null ? sub.id : (sub.meta as any)?.description ?? `Meta ${sub.id[1]}`;
}

function recordOf(sub: Sub) {
  return { app: "claude-code", state: sub.state ?? "working", ...(sub.title === null ? {} : { title: nameOf(sub) }) };
}

// A subagent with a good transcript, to stand beside the one a case is about.
function control(at = "t1"): Sub {
  return { id: CONTROL_ID, at, title: "Control", log: lines(read("/c/control.py")) };
}

// `exec`, run for real with a throwaway HOME as the person's: one per machine, "" for this computer.
class Shell {
  mode: "real" | "reject" | "hold" = "real";
  // How the next exec alone goes wrong, whatever the mode: it throws at once, or its stdout is not text.
  next: "throw" | "garbage" | null = null;
  held: { on: string | null; release: () => void; deliver: () => void }[] = [];

  constructor(readonly homes: Record<string, string>) {}

  exec: Exec = (cmd, args, opts) => {
    const fault = this.next;
    this.next = null;
    if (fault === "throw") {
      throw new Error("boom: the exec threw");
    }
    if (fault === "garbage") {
      return Promise.resolve({ stdout: 42 as unknown as string });
    }
    if (this.mode === "reject") {
      return Promise.reject(new Error("boom: the shell failed"));
    }
    const on = opts?.on ?? null;
    if (this.mode === "hold") {
      return new Promise(resolve => this.held.push({
        on,
        release: () => resolve({ stdout: "" }),
        deliver: () => resolve(this.run(this.homes[on ?? ""], cmd, args)),
      }));
    }
    return this.run(this.homes[on ?? ""], cmd, args);
  };

  // A command that exits non-zero still hands back what it printed, as the mod's exec does.
  run(home: string | undefined, cmd: string, args: string[]) {
    return new Promise<{ stdout: string }>(resolve => {
      if (!home) {
        return resolve({ stdout: "" });
      }
      const env: Record<string, string | undefined> = { ...process.env, HOME: home };
      delete env.CLAUDE_CONFIG_DIR; // a script that honored it would reach the real config folder
      // The cwd is the throwaway HOME: a script that ran something it was handed would write there, not here.
      execFile(cmd, args, { env, cwd: home, maxBuffer: 64 << 20 }, (_error, stdout) => resolve({ stdout: stdout ?? "" }));
    });
  }

  // Takes the held execs of `on` (every machine's when omitted) off the shelf.
  take(on?: string | null) {
    const mine = (h: { on: string | null }) => on === undefined || h.on === on;
    const go = this.held.filter(mine);
    this.held = this.held.filter(h => !mine(h));
    return go;
  }

  // They come back, with nothing printed.
  release(on?: string | null) {
    for (const h of this.take(on)) {
      h.release();
    }
  }

  // They run now, against the files as they are now, and come back with what they print.
  deliver(on?: string | null) {
    for (const h of this.take(on)) {
      h.deliver();
    }
  }
}

// ---- Reading the rows.

function textOf(node: any): string {
  return typeof node === "string" ? node : (node?.children ?? []).map(textOf).join(" ");
}

function norm(text: string) {
  return text.replace(/\s+/g, " ").trim();
}

function walk(node: any, visit: (node: any, chain: any[]) => void, chain: any[] = []) {
  if (!node || typeof node === "string") {
    return;
  }
  const here = [...chain, node];
  visit(node, here);
  for (const child of node.children ?? []) {
    walk(child, visit, here);
  }
}

function callsOf(node: any): unknown[][] {
  return node?.calls ?? [];
}

function called(node: any, method: string) {
  return callsOf(node).some(c => c[0] === method);
}

// The last value set for `method` on the way from the row down to a node: what a text style inherits.
function styled(chain: any[], method: string) {
  for (let i = chain.length - 1; i >= 0; i--) {
    const hit = callsOf(chain[i]).filter(c => c[0] === method).at(-1);
    if (hit) {
      return hit[1];
    }
  }
  return undefined;
}

// The path from the row down to a node that holds a text matching `match`; null when there is none.
function holding(root: any, match: (text: string) => boolean): any[] | null {
  let found: any[] | null = null;
  walk(root, (node, chain) => {
    const holds = (node.children ?? []).some((c: unknown) => typeof c === "string" && match(c));
    if (!found && node !== root && holds) {
      found = chain;
    }
  });
  return found;
}

// The text, in the row, that starts with `prefix`.
function textStarting(row: Row, prefix: string): string {
  const line = holding(row.node, text => text.startsWith(prefix));
  expect(line).not.toBeNull();
  return line!.at(-1).children.find((c: unknown) => typeof c === "string" && c.startsWith(prefix));
}

class Row {
  constructor(readonly node: any) {}

  get text() { return norm(textOf(this.node)); }

  get tooltips() {
    const all: string[] = [];
    walk(this.node, node => {
      for (const c of callsOf(node)) {
        if (c[0] === "tooltip" && typeof c[1] === "string") {
          all.push(c[1]);
        }
      }
    });
    return all;
  }

  // The whole row as data, its text and its tooltip and the rest: nothing secret may be in it.
  get blob() { return JSON.stringify(this.node, (_key, value) => typeof value === "function" ? undefined : value); }

  // The tree lines in front of the name: its empty children, but for a spinner.
  get depth() {
    return this.node.children.filter((c: any) => typeof c !== "string" && c.children.length === 0 && !called(c, "spin")).length;
  }

  get working() {
    let spins = false;
    walk(this.node, node => { spins ||= called(node, "spin"); });
    return spins;
  }
}

// The row shows `phrase` under `name`, and has it whole as its tooltip.
function expectPhrase(row: Row, name: string, phrase: string) {
  expect(row.text).toBe(norm(`${name} ${phrase}`));
  expect(row.tooltips).toContain(phrase);
}

// The row is the single line it is without this feature.
function expectPlain(row: Row, name: string) {
  expect(row.text).toBe(norm(name));
  expect(row.tooltips).toEqual([]);
  expect(callsOf(row.node).some(c => c[0] === "h" && c[1] === 26)).toBe(true);
}

class Scene {
  base = 0;

  constructor(
    readonly m: Mounted, readonly shell: Shell, readonly homes: Record<string, string>, readonly terms: Term[],
    readonly subs: Sub[], readonly clock: { win: Win },
  ) {}

  address(sub: Sub) { return `${sub.at ?? "t1"}#${sub.id}`; }

  row(sub: Sub) {
    const node = this.m.rows().get(this.address(sub));
    if (!node) {
      throw new Error(`no row for ${this.address(sub)}`);
    }
    return new Row(node);
  }

  // The activity execs: what the ticks ran after the meta lookups.
  get ticked() { return this.m.calls.slice(this.base); }

  dir(sub: Sub) { return join(this.homes[machineOf(sub.at ?? "t1")], sub.folder ?? SESSION, "subagents"); }

  log(sub: Sub) { return join(this.dir(sub), `agent-${sub.id}.jsonl`); }

  meta(sub: Sub) { return join(this.dir(sub), `agent-${sub.id}.meta.json`); }

  records(sub: Sub) { return this.terms.find(term => term.address === (sub.at ?? "t1"))!.records!; }

  state(sub: Sub, state: string) { this.records(sub)[sub.id].state = state; }

  addRecord(sub: Sub) { this.records(sub)[sub.id] = recordOf(sub); }

  // The record is gone from its terminal, as when Claude Code drops a subagent.
  dropRecord(sub: Sub) { delete this.records(sub)[sub.id]; }

  // The terminal is gone from terminals() and agents(). It is handed back for returnTerm().
  dropTerm(address: string) {
    const at = this.terms.findIndex(term => term.address === address);
    return this.terms.splice(at, 1)[0];
  }

  // A terminal is back at the address, holding new records for `subs` and nothing it held before.
  returnTerm(term: Term, ...subs: Sub[]) {
    term.records = {};
    this.terms.push(term);
    for (const sub of subs) {
      this.addRecord(sub);
    }
  }

  // As the app does: it renders what the data says, and the timer fires after.
  async tick() {
    this.m.rows();
    await this.m.fire();
    await this.m.settle();
  }
}

async function put(path: string, data: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data);
}

async function writeFiles(dir: string, sub: Sub) {
  if (sub.meta !== null) {
    const meta = sub.meta ?? { description: `Meta ${sub.id[1]}`, spawnDepth: 1 };
    await put(join(dir, `agent-${sub.id}.meta.json`), typeof meta === "string" ? meta : JSON.stringify(meta));
  }
  if (sub.log === DIRECTORY) {
    await mkdir(join(dir, `agent-${sub.id}.jsonl`), { recursive: true });
  } else if (sub.log !== undefined) {
    await put(join(dir, `agent-${sub.id}.jsonl`), sub.log);
  }
}

// Mounts the mod over `subs` (working Claude Code subagents unless said), their files on their machines' HOMEs, renders,
// and runs the meta lookups. `extra` are more terminals; `shellRecord` adds a background shell to t1, `records` more
// records of any kind.
type SceneOptions = {
  extra?: Term[]; shellRecord?: boolean; records?: Record<string, Record<string, unknown>>; lookup?: boolean; win?: Win;
};

async function scene(mount: Mount, subs: Sub[], body: (s: Scene) => Promise<void>, opts: SceneOptions = {}) {
  const homes: Record<string, string> = {};
  for (const sub of subs) {
    homes[machineOf(sub.at ?? "t1")] ??= await mkdtemp(join(tmpdir(), "herdr-activity-"));
  }
  try {
    const terms: Term[] = [];
    for (const sub of subs) {
      const at = sub.at ?? "t1";
      await writeFiles(join(homes[machineOf(at)], sub.folder ?? SESSION, "subagents"), sub);
      let term = terms.find(candidate => candidate.address === at);
      if (!term) {
        term = { address: at, app: "claude-code", records: {} };
        terms.push(term);
      }
      if (sub.record !== false) {
        term.records![sub.id] = recordOf(sub);
      }
    }
    if (opts.shellRecord) {
      terms[0].records!.b1ri45apb = { app: "claude-code", state: "working", title: "npm run dev" };
    }
    Object.assign(terms[0].records!, opts.records);
    terms.push(...(opts.extra ?? []));
    const shell = new Shell(homes);
    const clock = { win: opts.win === undefined ? { visible: true } : opts.win };
    const m = mount({ terms, exec: shell.exec, window: () => clock.win });
    const s = new Scene(m, shell, homes, terms, subs, clock);
    m.rows();
    if (opts.lookup !== false) {
      await m.lookup();
    }
    s.base = m.calls.length;
    await body(s);
  } finally {
    for (const home of Object.values(homes)) {
      await rm(home, { recursive: true, force: true });
    }
  }
}

// One working subagent, "Review", with `log` for its transcript: its row once the timer has fired.
function reviewed(mount: Mount, log: string, check: (row: Row, s: Scene) => void | Promise<void>) {
  return scene(mount, [{ id: A, title: "Review", log }], async s => {
    await s.tick();
    await check(s.row(s.subs[0]), s);
  });
}

// `sub` and a control, the timer fired: the control shows its phrase, and `check` judges `sub`'s row.
function beside(mount: Mount, sub: Sub, check: (row: Row, s: Scene) => void | Promise<void>) {
  return scene(mount, [{ title: "Review", ...sub }, control()], async s => {
    await s.tick();
    await check(s.row(s.subs[0]), s);
    expectPhrase(s.row(s.subs[1]), "Control", "Reading control.py");
  });
}

// A call as text, its shell script shortened: what is left names the files the call is about.
function brief(call: unknown) {
  return JSON.stringify(call, (_key, value) => typeof value === "string" && value.length > 300 ? "<script>" : value);
}

// One tick, and how many times the view was asked to redraw during it.
async function redraws(s: Scene) {
  const before = s.m.notifies();
  await s.tick();
  return s.m.notifies() - before;
}

// One tick as the app runs it after the data changed: the mod has rendered the new data first, or has not (a block
// that is not shown does not render, and its timer runs on).
async function tickAfterChange(s: Scene, rendered: boolean) {
  if (rendered) {
    await s.tick();
  } else {
    await s.m.fire();
    await s.m.settle();
  }
}

// ---- The tool calls and the phrases they make.

type Case = { name: string; log: string; phrase: string; secrets?: string[] };

function edit(file_path: string, old_string = "a", new_string = "b") {
  return tool("Edit", { file_path, old_string, new_string });
}

const CASES: Case[] = [
  { name: "Read", log: lines(tool("Read", { file_path: "/a/b.py", offset: 10, limit: 50 })), phrase: "Reading b.py" },
  { name: "Read of a path with spaces, a dollar and backticks", log: lines(read("/a/b c/$d `x`.py")), phrase: "Reading $d `x`.py" },
  { name: "Read of a name that is not ASCII", log: lines(read("/a/é日本.py")), phrase: "Reading é日本.py" },
  {
    name: "Edit, its text before its path", phrase: "Editing b.py", secrets: [`${SECRET}-OLD`, `${SECRET}-NEW`],
    log: lines(tool("Edit", { old_string: `${SECRET}-OLD`, new_string: `${SECRET}-NEW`, file_path: "/a/b.py", replace_all: false })),
  },
  {
    name: "Edit, its path before its text", phrase: "Editing b.py", secrets: [`${SECRET}-OLD`, `${SECRET}-NEW`],
    log: lines(tool("Edit", { file_path: "/a/b.py", old_string: `${SECRET}-OLD`, new_string: `${SECRET}-NEW` })),
  },
  {
    name: "Edit whose old text quotes another file_path", phrase: "Editing real.py", secrets: [`${SECRET}-OLD`, "fake.py", "evil"],
    log: lines(edit("/a/real.py", `${SECRET}-OLD {"file_path":"/evil/fake.py"}`)),
  },
  {
    name: "Write whose content quotes another file_path", phrase: "Writing real.txt", secrets: [`${SECRET}-BODY`, "fake.py", "evil"],
    log: lines(tool("Write", { content: `${SECRET}-BODY {"file_path":"/evil/fake.py"}`, file_path: "/a/real.txt" })),
  },
  {
    name: "Write with 100 KB of content before its path", phrase: "Writing big.txt", secrets: [`${SECRET}-BIG`],
    log: lines(tool("Write", { content: `${SECRET}-BIG ` + "x".repeat(100_000), file_path: "/a/big.txt" })),
  },
  {
    name: "Bash with a description after its command", phrase: "Fetch the page", secrets: [`${SECRET}-CMD`, "curl", "Bearer"],
    log: lines(tool("Bash", { command: `curl -H 'Authorization: Bearer ${SECRET}-CMD' https://x.test`, description: "Fetch the page", timeout: 5000 })),
  },
  {
    name: "Bash with a description before its command", phrase: "Fetch the page", secrets: [`${SECRET}-CMD`],
    log: lines(tool("Bash", { description: "Fetch the page", command: `echo ${SECRET}-CMD` })),
  },
  {
    name: "Bash without a description", phrase: "Running a command", secrets: [`${SECRET}-CMD`, "echo"],
    log: lines(tool("Bash", { command: `echo ${SECRET}-CMD`, run_in_background: true })),
  },
  {
    name: "Bash without a description, its command quoting one", phrase: "Running a command", secrets: [`${SECRET}-FAKE`, `${SECRET}-CMD`],
    log: lines(tool("Bash", { command: `echo '{"description":"${SECRET}-FAKE"}' && ${SECRET}-CMD` })),
  },
  {
    name: "Bash with a description, its command quoting another", phrase: "Print the JSON", secrets: [`${SECRET}-FAKE`],
    log: lines(tool("Bash", { command: `echo '{"description":"${SECRET}-FAKE"}'`, description: "Print the JSON" })),
  },
  {
    name: "Bash whose input comes before the tool's name", phrase: "Do the thing", secrets: [`${SECRET}-FIRST`],
    log: lines(assistant([{ type: "tool_use", id: "toolu_01", input: { command: `echo ${SECRET}-FIRST`, description: "Do the thing" }, name: "Bash" }])),
  },
  {
    name: "Agent", phrase: "Audit the cache", secrets: [`${SECRET}-PROMPT`],
    log: lines(tool("Agent", { description: "Audit the cache", prompt: `${SECRET}-PROMPT read everything`, subagent_type: "Explore" })),
  },
  {
    name: "Task", phrase: "Audit the cache", secrets: [`${SECRET}-PROMPT`],
    log: lines(tool("Task", { description: "Audit the cache", prompt: `${SECRET}-PROMPT read everything`, subagent_type: "Explore" })),
  },
  { name: "Grep", log: lines(tool("Grep", { pattern: "foo.*bar", path: "/src", output_mode: "content", "-n": true })), phrase: "Searching for foo.*bar" },
  { name: "Glob", log: lines(tool("Glob", { pattern: "**/*.test.ts", path: "/x" })), phrase: "Finding **/*.test.ts" },
  {
    name: "WebFetch, a tool of no phrase of its own", phrase: "Using WebFetch", secrets: [`${SECRET}-URL`, `${SECRET}-ASK`],
    log: lines(tool("WebFetch", { url: `https://x.test/${SECRET}-URL`, prompt: `${SECRET}-ASK` })),
  },
  {
    name: "an MCP tool", phrase: "Using mcp__srv__lookup", secrets: [`${SECRET}-Q`],
    log: lines(tool("mcp__srv__lookup", { query: `${SECRET}-Q` })),
  },
  {
    name: "TodoWrite", phrase: "Using TodoWrite", secrets: [`${SECRET}-TODO`],
    log: lines(tool("TodoWrite", { todos: [{ content: `${SECRET}-TODO`, status: "pending" }] })),
  },
  {
    name: "a tool call after thinking and text", phrase: "Reading b.py",
    log: lines(assistant([{ type: "thinking", thinking: "hm", signature: "s" }, { type: "text", text: "Let me look." }, call("Read", { file_path: "/a/b.py" })])),
  },
  {
    name: "several tool calls in one line: the first", phrase: "Reading first.py",
    log: lines(assistant([{ type: "text", text: "Both." }, call("Read", { file_path: "/a/first.py" }), call("Edit", { file_path: "/a/second.py", old_string: "a", new_string: "b" })])),
  },
  {
    name: "a Bash without a description before an Agent with one", phrase: "Running a command", secrets: [`${SECRET}-CMD`, "Second agent"],
    log: lines(assistant([call("Bash", { command: `echo ${SECRET}-CMD` }), call("Agent", { description: "Second agent", prompt: "p" })])),
  },
  { name: "a line with its top-level type after its message", log: lines(assistant([call("Read", { file_path: "/a/b.py" })], true)), phrase: "Reading b.py" },
  { name: "a tool call with a caller", log: lines(assistant([call("Read", { file_path: "/a/b.py" }, { caller: { type: "direct" } })])), phrase: "Reading b.py" },
  // JSON's escapes are decoded, and in the right order: `\\new` is a backslash and "new", not a backslash and a newline.
  {
    name: "a description with quotes, a newline and backslashes", phrase: 'Say "hi" then C:\\new\\temp',
    log: lines(tool("Bash", { command: "x", description: 'Say "hi"\nthen C:\\new\\temp' })),
  },
  { name: "a Grep pattern with a quote and a backslash", log: lines(tool("Grep", { pattern: '"quoted"\\d+' })), phrase: 'Searching for "quoted"\\d+' },
  { name: "a description that is not ASCII", log: lines(tool("Bash", { command: "x", description: "Révise le résumé 日本語" })), phrase: "Révise le résumé 日本語" },
];

// ---- Lines that are not the last tool call: each follows a real `Read /real/real.py`, and none may be taken for it.

const evil = call("Read", { file_path: "/evil/decoy.py" });
const blobMessages = Array.from({ length: 200 }, (_, i) => assistantObject([call("Read", { file_path: `/evil/blob-${i}.py` }), { type: "text", text: "x".repeat(60) }]));
const DECOYS: [string, string][] = [
  ["a user line quoting an assistant line as text", result(assistant([evil]))],
  ["an api-request line whose nested assistant object comes before its own type", JSON.stringify({ request: assistantObject([evil]), type: "api-request" })],
  ["a 100 KB api-request-blob line nesting assistant lines", JSON.stringify({ type: "api-request-blob", messages: blobMessages })],
  ["a user line whose message says its role is assistant", JSON.stringify({ ...envelope, type: "user", message: { role: "assistant", content: [evil] } })],
  ["a user line with an assistant object in its tool result", result(assistantObject([evil]))],
  ["an attachment line nesting an assistant object", JSON.stringify({ ...envelope, type: "attachment", attachment: assistantObject([evil]) })],
  ["a system line nesting an assistant object", JSON.stringify({ type: "system", subtype: "note", content: "x", detail: assistantObject([evil]) })],
];

// ---- A subagent with nothing to show: its row stays the single line it is. Each stands beside a control.

const NOTHING: [string, Partial<Sub>][] = [
  ["has no transcript file", {}],
  ["has an empty transcript", { log: "" }],
  ["has a transcript with no tool call", { log: lines(result("hi"), said("Thinking about it"), assistant([{ type: "thinking", thinking: "hm", signature: "s" }])) }],
  ["has a transcript of nothing but junk", { log: "not json\n{broken\n\n" }],
  ["has a transcript that cannot be read", { log: DIRECTORY as any }],
  ["has a meta file that says it finished", { log: lines(read("/a/b.py")), meta: { description: "Done", spawnDepth: 1, finished: true } }],
  ["has a meta file that says it finished, spaced the other way", { log: lines(read("/a/b.py")), meta: '{"description":"Done","spawnDepth":1,"finished": true}' }],
];

// The first meta lookup of a subagent goes wrong in one way, and the exec is fine after.
const FIRST_LOOKS: [string, "throw" | "garbage"][] = [
  ["an exec that throws at once", "throw"],
  ["an exec whose output is not text", "garbage"],
];

export function defineActivityTests(label: string, mount: Mount) {
  const shelled = HAS_SH ? test : test.skip;
  const t = (name: string, body: () => Promise<void>) => shelled(`${label}: ${name}`, body);
  const whereModesHide = HAS_SH && MODES_HIDE ? test : test.skip;

  t("registers one 4 s timer, however often it renders", () => scene(mount, [{ id: A, log: lines(read("/a/b.py")) }], async s => {
    s.m.rows(); s.m.rows(); s.m.rows();
    expect(s.m.timers().filter(ms => ms === 4000)).toHaveLength(1);
  }));

  // ---- Which tool call, and what it says.

  for (const c of CASES) {
    t(`a working subagent's row shows "${c.phrase}" for ${c.name}`, () => reviewed(mount, c.log, row => {
      expectPhrase(row, "Review", c.phrase);
      for (const secret of c.secrets ?? []) {
        expect(row.blob).not.toContain(secret);
      }
    }));
  }

  t("shows the newest tool call, not the first", () => reviewed(
    mount, lines(read("/a/old.py"), result("ok"), edit("/a/new.py"), result("ok")),
    row => expectPhrase(row, "Review", "Editing new.py"),
  ));

  t("falls back to the earlier tool call when the last assistant turn is only text", () => reviewed(
    mount, lines(read("/a/x.py"), result("ok"), said("All done.")),
    row => expectPhrase(row, "Review", "Reading x.py"),
  ));

  t("does not take an assistant text that quotes a tool call for one", () => reviewed(
    mount, lines(read("/a/x.py"), said(`The call looked like {"type":"tool_use","name":"Bash","input":{"description":"${SECRET}-FAKE"}}`)),
    row => {
      expectPhrase(row, "Review", "Reading x.py");
      expect(row.blob).not.toContain(`${SECRET}-FAKE`);
    },
  ));

  t("takes the newer of two lines whose top-level types sit in different places", () => reviewed(
    mount, lines(read("/a/old.py"), assistant([call("Read", { file_path: "/a/new.py" })], true)),
    row => expectPhrase(row, "Review", "Reading new.py"),
  ));

  for (const [what, decoy] of DECOYS) {
    t(`does not take ${what} for a tool call`, () => reviewed(mount, lines(read("/real/real.py"), decoy), row => {
      expectPhrase(row, "Review", "Reading real.py");
      expect(row.blob).not.toContain("evil");
    }));
  }

  // The line being written has no newline yet: it is not a line, even when what is there parses.
  t("ignores a last line that has no newline, even when it is complete JSON", () => beside(
    mount, { id: A, log: lines(read("/a/older.py")) + read("/a/newest.py") },
    row => expectPhrase(row, "Review", "Reading older.py"),
  ));

  t("ignores a last line cut off in the middle of a write", () => reviewed(
    mount, lines(read("/a/older.py")) + read("/a/newest.py").slice(0, 300),
    row => expectPhrase(row, "Review", "Reading older.py"),
  ));

  t("skips lines that are not JSON, and blank ones", () => reviewed(
    mount, lines(read("/a/x.py"), "", "not json at all", '{"type":"assistant",broken', ""),
    row => expectPhrase(row, "Review", "Reading x.py"),
  ));

  t("reads a line of 100 KB that holds the tool call at its end", () => reviewed(
    mount, lines(assistant([{ type: "text", text: "t".repeat(100_000) }, call("Read", { file_path: "/a/end.py" })])),
    row => expectPhrase(row, "Review", "Reading end.py"),
  ));

  t("reads a line of 100 KB that holds the tool call at its start", () => reviewed(
    mount, lines(assistant([call("Read", { file_path: "/a/start.py" }), { type: "text", text: "t".repeat(100_000) }])),
    row => expectPhrase(row, "Review", "Reading start.py"),
  ));

  // ---- Only the tail of the file is read.

  t("finds a tool call 300 KB before the end of the transcript", () => reviewed(
    mount, lines(read("/n/near.py")) + pad(300_000),
    row => expectPhrase(row, "Review", "Reading near.py"),
  ));

  t("does not look 700 KB back for a tool call", () => beside(
    mount, { id: A, log: lines(read("/f/far.py")) + pad(700_000) },
    row => expectPlain(row, "Review"),
  ));

  t("reads a 10 MB transcript for the tool call at its end, not the one at its start", () => reviewed(
    mount, lines(read("/o/ancient.py")) + pad(9_500_000) + lines(edit("/l/last.py")) + pad(2_000),
    row => expectPhrase(row, "Review", "Editing last.py"),
  ));

  t("does not read a 10 MB transcript from its start", () => beside(
    mount, { id: A, log: lines(read("/o/lonely.py")) + pad(9_600_000) },
    row => expectPlain(row, "Review"),
  ));

  t("does not take a line the read window cuts in half", () => {
    // The cut line is 105 KB, and 495 KB follow it: 512 KB back from the end, or 512000 bytes, is inside it. Its type
    // comes last, so the part the window keeps holds the whole tool call and the type: all but its start.
    const straddler = assistant([{ type: "text", text: "t".repeat(104_000) }, call("Read", { file_path: "/s/straddle.py" })], true) + "\n";
    const tail = pad(495_000);
    expect(tail.length).toBeLessThan(500_000);
    expect(straddler.length + tail.length).toBeGreaterThan(530_000);
    return beside(mount, { id: A, log: lines(read("/o/old.py")) + pad(200_000) + straddler + tail }, row => expectPlain(row, "Review"));
  });

  // ---- When there is nothing to show.

  for (const [what, extra] of NOTHING) {
    t(`a row shows no activity for a subagent that ${what}`, () => beside(mount, { id: A, ...extra }, row => expectPlain(row, "Review")));
  }

  // Only where a file at mode 000 is out of the user's reach: not as root, not on Windows.
  whereModesHide(
    `${label}: a row shows no activity for a subagent whose transcript the user has no right to read`,
    () => scene(mount, [{ id: A, title: "Review", log: lines(read("/a/b.py")) }, control()], async s => {
      await chmod(s.log(s.subs[0]), 0o000);
      await s.tick();
      expectPlain(s.row(s.subs[0]), "Review");
      expectPhrase(s.row(s.subs[1]), "Control", "Reading control.py");
    }),
  );

  t("a row shows the activity of a subagent whose meta file says it did not finish", () => scene(mount, [
    { id: A, title: "Review", meta: { description: "Going", spawnDepth: 1, finished: false }, log: lines(read("/a/b.py")) },
  ], async s => {
    await s.tick();
    expectPhrase(s.row(s.subs[0]), "Review", "Reading b.py");
  }));

  for (const state of ["idle", "done", "blocked"]) {
    t(`a row shows no activity for a ${state} subagent, however good its transcript`, () => beside(
      mount, { id: A, state, log: lines(read("/a/b.py")) },
      row => {
        expect(row.text).not.toContain("Reading");
        expect(row.tooltips).toEqual([]);
      },
    ));
  }

  t("a subagent whose meta file is nowhere gets no activity, though its transcript sits in a project folder", () => beside(
    mount, { id: A, meta: null, log: lines(read("/a/lost.py")) },
    row => expectPlain(row, "Review"),
  ));

  t("takes the transcript where the meta file sat, not from a folder that happens to hold one of that name", () => scene(mount, [
    { id: A, title: "Review", log: lines(read("/a/real.py")) },
  ], async s => {
    // Copies of its transcript sort before and after the real one, in this config folder and another.
    for (const folder of [".claude/projects/-aaa/s0", ".claude/projects/-zzz/s9", ".claudew/projects/-aaa/s0"]) {
      await put(join(s.homes[""], folder, "subagents", `agent-${A}.jsonl`), lines(read("/a/decoy.py")));
    }
    await s.tick();
    expectPhrase(s.row(s.subs[0]), "Review", "Reading real.py");
  }));

  // ---- Where the files are.

  for (const [site, folder] of [["the session folder", SESSION], ["an earlier session folder", EARLIER], ["another config folder", OTHER_CONFIG]]) {
    t(`finds the transcript beside a meta file in ${site}`, () => scene(mount, [{ id: A, title: "Review", folder, log: lines(read("/a/b.py")) }], async s => {
      await s.tick();
      expectPhrase(s.row(s.subs[0]), "Review", "Reading b.py");
    }));
  }

  t("finds the transcript in a folder whose name has spaces, quotes and shell syntax, and runs nothing from it", () => {
    const folder = `.claude/projects/-My Project's [1] $(touch CANARY); \`touch CANARY2\` & "q" *?/s 1`;
    return scene(mount, [{ id: A, title: null, folder, log: lines(read("/a/b.py")) }], async s => {
      // The meta lookup already names the row: the folder itself is not what fails below.
      expect(s.row(s.subs[0]).text).toBe("Meta 1");
      await s.tick();
      expectPhrase(s.row(s.subs[0]), "Meta 1", "Reading b.py");
      for (const canary of ["CANARY", "CANARY2"]) {
        expect(existsSync(join(s.homes[""], canary))).toBe(false);
      }
    });
  });

  // ---- Titles, nesting, attribution.

  t("a record's title stays its row's name, and the phrase comes besides it", () => scene(mount, [
    { id: A, title: "Review", log: lines(read("/a/titled.py")) },
    { id: B, title: null, log: lines(edit("/a/untitled.py")) },
  ], async s => {
    await s.tick();
    expectPhrase(s.row(s.subs[0]), "Review", "Reading titled.py");
    expectPhrase(s.row(s.subs[1]), "Meta 2", "Editing untitled.py");
  }));

  t("a nested subagent and its parent each show their own phrase, and the dropped one above them shows none", () => scene(mount, [
    { id: A, title: "Parent", meta: { description: "Parent", spawnDepth: 2, parentAgentId: C }, log: lines(read("/a/parent.py")) },
    { id: B, title: "Child", meta: { description: "Child", spawnDepth: 3, parentAgentId: A }, log: lines(edit("/a/child.py")) },
    // Claude Code drops the one that waits on its own subagent from the records: its row is idle.
    { id: C, record: false, meta: { description: "Audit the cache", spawnDepth: 1 }, log: lines(read("/a/dropped.py")) },
  ], async s => {
    await s.tick();
    expect([...s.m.rows().keys()]).toEqual([`t1#${C}`, `t1#${A}`, `t1#${B}`]);
    const dropped = new Row(s.m.rows().get(`t1#${C}`));
    expect(dropped.text).toBe("Audit the cache");
    expect(dropped.tooltips).toEqual([]);
    expectPhrase(s.row(s.subs[0]), "Parent", "Reading parent.py");
    expectPhrase(s.row(s.subs[1]), "Child", "Editing child.py");
  }));

  t("gives each row the phrase of its own transcript, and none to the one whose transcript is missing", () => scene(mount, [
    { id: A, title: "First", log: lines(read("/a/x.py")) },
    { id: B, title: "Second" },
    { id: C, title: "Third", log: lines(read("/a/z.py")) },
  ], async s => {
    await s.tick();
    expectPhrase(s.row(s.subs[0]), "First", "Reading x.py");
    expectPlain(s.row(s.subs[1]), "Second");
    expectPhrase(s.row(s.subs[2]), "Third", "Reading z.py");
  }));

  t("a sibling that shows up after the first lookup gets its phrase without another meta lookup", () => scene(mount, [
    { id: A, title: "First", log: lines(read("/a/x.py")) },
    { id: B, title: "Sibling", record: false, log: lines(read("/a/y.py")) },
  ], async s => {
    // The first lookup swept the folder, and B's meta file with it.
    s.addRecord(s.subs[1]);
    s.m.rows();
    await s.m.lookup();
    s.base = s.m.calls.length;
    await s.tick();
    expectPhrase(s.row(s.subs[1]), "Sibling", "Reading y.py");
    expect(s.ticked).toHaveLength(1);
  }));

  // ---- How the row looks.

  t("the phrase is a second line under the name: dim, size 11, truncated, and the row's tooltip", () => reviewed(
    mount, lines(tool("Bash", { command: "x", description: "Check the cache" })),
    row => {
      expectPhrase(row, "Review", "Check the cache");
      const line = holding(row.node, text => text === "Check the cache")!;
      expect(styled(line, "text_color")).toBe(THEME.dim);
      expect(styled(line, "text_size")).toBe(11);
      expect(line.slice(1).some(node => called(node, "truncate"))).toBe(true);
      // The name has a line of its own.
      expect(holding(row.node, text => text === "Review")!.at(-1)).not.toBe(line.at(-1));
    },
  ));

  t("a row with no phrase is today's single line: its name, its tree lines, its spinner, height 26, no tooltip", () => scene(mount, [
    { id: A, title: "Review" }, control(),
  ], async s => {
    const before = s.row(s.subs[0]);
    const shape = [before.text, before.depth, before.working];
    expect(shape).toEqual(["Review", 1, true]);
    await s.tick();
    const after = s.row(s.subs[0]);
    expectPlain(after, "Review");
    expect([after.text, after.depth, after.working]).toEqual(shape);
    // A lookup that found nothing leaves the row as it was: no empty second line, no tooltip.
    expect(after.blob).toBe(before.blob);
    expectPhrase(s.row(s.subs[1]), "Control", "Reading control.py");
  }));

  t("a phrase is cut to 120 characters, and the tooltip says the same", () => reviewed(
    mount, lines(tool("Bash", { command: "x", description: "abcdefghij".repeat(20) })),
    row => {
      const shown = textStarting(row, "abcdefghij".repeat(10));
      expect(shown.length).toBeLessThanOrEqual(120);
      expect(row.tooltips).toContain(shown);
    },
  ));

  t("a phrase of 150 characters that are not ASCII is cut to 120 characters, not to 120 bytes", () => reviewed(
    mount, lines(tool("Bash", { command: "x", description: "日".repeat(150) })),
    row => {
      const shown = textStarting(row, "日".repeat(100));
      expect(shown.length).toBeLessThanOrEqual(120);
    },
  ));

  t("a Read of a very long name is cut to 120 characters too", () => reviewed(
    mount, lines(read(`/a/${"x".repeat(200)}.py`)),
    row => expect(textStarting(row, `Reading ${"x".repeat(90)}`).length).toBeLessThanOrEqual(120),
  ));

  t("control characters, an escape sequence among them, never reach the row", () => reviewed(
    mount, lines(tool("Bash", { command: "x", description: "\u001b[31mred\u001b[0m alert\u0007 bell\r end" })),
    row => {
      expect(row.text).toMatch(/^Review .*red.*alert.*bell.*end/);
      const strings: string[] = [...row.tooltips];
      walk(row.node, node => strings.push(...(node.children ?? []).filter((c: unknown) => typeof c === "string")));
      for (const text of strings) {
        expect(text).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      }
    },
  ));

  // ---- When it looks.

  const HIDDEN_WINDOWS: [string, Win][] = [["there is none", null], ["it is not visible", { visible: false }]];
  for (const [what, win] of HIDDEN_WINDOWS) {
    t(`a tick does nothing while ${what}, and looks once the window shows`, () => scene(mount, [control()], async s => {
      s.clock.win = win;
      const notified = s.m.notifies();
      await s.tick();
      expect(s.ticked).toHaveLength(0);
      expect(s.m.notifies()).toBe(notified);
      expectPlain(s.row(s.subs[0]), "Control");
      s.clock.win = { visible: true };
      await s.tick();
      expect(s.ticked).toHaveLength(1);
      expectPhrase(s.row(s.subs[0]), "Control", "Reading control.py");
    }));
  }

  t("a tick does nothing while no Claude Code subagent works, though shells, Codex and Hermes records do", () => scene(mount, [
    { ...control(), state: "idle" },
  ], async s => {
    await s.tick();
    expect(s.ticked).toHaveLength(0);
    expectPlain(s.row(s.subs[0]), "Control");
    s.state(s.subs[0], "working");
    await s.tick();
    expect(s.ticked).toHaveLength(1);
    expectPhrase(s.row(s.subs[0]), "Control", "Reading control.py");
  }, {
    shellRecord: true,
    extra: [
      { address: "t2", app: "codex", records: { "startup/update": { app: "codex", state: "working", title: "Updating" } } },
      { address: "t3", app: "hermes", records: { "helper/1": { state: "working", title: "Research" } } },
    ],
  }));

  t("a row goes back to its single line as soon as its record stops working, without a tick", () => scene(mount, [control()], async s => {
    await s.tick();
    expectPhrase(s.row(s.subs[0]), "Control", "Reading control.py");
    s.state(s.subs[0], "idle");
    const row = s.row(s.subs[0]);
    expect(row.text).toBe("Control");
    expect(row.tooltips).toEqual([]);
  }));

  t("a subagent that was idle when it was found shows its phrase once it works", () => scene(mount, [
    { id: A, title: "Review", state: "idle", log: lines(read("/a/b.py")) },
  ], async s => {
    await s.tick();
    expect(s.ticked).toHaveLength(0);
    s.state(s.subs[0], "working");
    await s.tick();
    expectPhrase(s.row(s.subs[0]), "Review", "Reading b.py");
  }));

  const FOUR: Sub[] = [
    { id: A, at: "t1", title: "One", log: lines(read("/local/one.py")) },
    { id: B, at: "t1", title: "Two", log: lines(read("/local/two.py")) },
    { id: C, at: "t2", title: "Three", log: lines(read("/local/three.py")) },
    { id: D, at: "vps/t3", title: "Remote", log: lines(read("/remote/four.py")) },
  ];

  t("one exec per machine per tick covers every working subagent there, with its machine and a timeout", () => scene(mount, FOUR, async s => {
    await s.tick();
    // Two machines, two execs: this computer's (on: null) and vps's.
    const on = s.ticked.map(c => (c[2] as any).on);
    expect(on.filter(machine => machine === null)).toHaveLength(1);
    expect(on.filter(machine => machine === "vps")).toHaveLength(1);
    expect(on).toHaveLength(2);
    for (const c of s.ticked) {
      expect(typeof (c[2] as any).timeout).toBe("number");
    }
    await s.tick();
    expect(s.ticked).toHaveLength(4);
  }));

  t("each machine's phrases come from its own files", () => scene(mount, FOUR, async s => {
    await s.tick();
    // The remote HOME holds only the remote subagent's files, and this computer's none of them.
    expectPhrase(s.row(s.subs[0]), "One", "Reading one.py");
    expectPhrase(s.row(s.subs[1]), "Two", "Reading two.py");
    expectPhrase(s.row(s.subs[2]), "Three", "Reading three.py");
    expectPhrase(s.row(s.subs[3]), "Remote", "Reading four.py");
  }));

  t("a background shell's record and a record whose id has shell syntax are never handed to the exec", () => scene(mount, [
    control(),
  ], async s => {
    await s.tick();
    expectPhrase(s.row(s.subs[0]), "Control", "Reading control.py");
    expect(s.ticked).toHaveLength(1);
    // Neither record is a subagent: no row, no lookup, and nothing of either in any exec, the meta lookup's included.
    expect([...s.m.rows().keys()]).toEqual([s.address(s.subs[0])]);
    expect(JSON.stringify(s.m.calls)).not.toContain("b1ri45apb");
    expect(JSON.stringify(s.m.calls)).not.toContain("CANARY");
    expect(existsSync(join(s.homes[""], "CANARY"))).toBe(false);
  }, {
    shellRecord: true,
    records: { "a0123456789abcdef$(touch CANARY)": { app: "claude-code", state: "working", title: "odd" } },
  }));

  t("the exec leaves out the subagents that do not work", () => scene(mount, [
    { id: A, title: "Working", log: lines(read("/a/w.py")) },
    { id: B, title: "Waiting", state: "blocked", log: lines(read("/a/b.py")) },
    { id: C, title: "Resting", state: "idle", log: lines(read("/a/i.py")) },
  ], async s => {
    await s.tick();
    expect(s.ticked).toHaveLength(1);
    expect(JSON.stringify(s.ticked)).not.toContain(B);
    expect(JSON.stringify(s.ticked)).not.toContain(C);
    expectPhrase(s.row(s.subs[0]), "Working", "Reading w.py");
  }));

  t("a tick skips a machine whose last exec still runs, and asks it again once it is back", () => scene(mount, [
    { id: A, title: "Review", log: lines(read("/a/b.py")) },
  ], async s => {
    s.shell.mode = "hold";
    await s.m.fire();
    await s.m.fire();
    expect(s.ticked).toHaveLength(1);
    s.shell.release();
    await flush();
    await s.m.fire();
    expect(s.ticked).toHaveLength(2);
    s.shell.release();
    await s.m.settle();
  }));

  t("a tick that skips one machine still asks the other", () => scene(mount, [
    { id: A, at: "t1", title: "Local", log: lines(read("/local/a.py")) },
    { id: B, at: "vps/t3", title: "Remote", log: lines(read("/remote/b.py")) },
  ], async s => {
    s.shell.mode = "hold";
    await s.m.fire();
    expect(s.ticked).toHaveLength(2);
    // Only vps's exec comes back; this computer's runs on.
    s.shell.release("vps");
    await flush();
    await s.m.fire();
    expect(s.ticked.slice(2).map(c => (c[2] as any).on)).toEqual(["vps"]);
    s.shell.release();
    await s.m.settle();
  }));

  // ---- The view redraws when a tick added, changed or removed a phrase, and only then.

  t("the view redraws once a tick adds a phrase", () => scene(mount, [
    { id: A, title: "Review", log: lines(read("/a/b.py")) },
  ], async s => {
    expect(await redraws(s)).toBeGreaterThan(0);
    expect(s.ticked).toHaveLength(1);
    expectPhrase(s.row(s.subs[0]), "Review", "Reading b.py");
  }));

  t("the view redraws once a tick changes a phrase", () => reviewed(
    mount, lines(read("/a/first.py")),
    async (_row, s) => {
      await appendFile(s.log(s.subs[0]), lines(result("ok"), edit("/a/second.py")));
      expect(await redraws(s)).toBeGreaterThan(0);
      expectPhrase(s.row(s.subs[0]), "Review", "Editing second.py");
    },
  ));

  t("the view redraws once a tick removes a phrase", () => reviewed(
    mount, lines(read("/a/b.py")),
    async (_row, s) => {
      await put(s.meta(s.subs[0]), JSON.stringify({ description: "Meta 1", spawnDepth: 1, finished: true }));
      expect(await redraws(s)).toBeGreaterThan(0);
      expectPlain(s.row(s.subs[0]), "Review");
    },
  ));

  t("the view does not redraw when a tick finds the phrase it already has", () => reviewed(
    mount, lines(read("/a/b.py")),
    async (_row, s) => {
      expect(await redraws(s)).toBe(0);
      expect(s.ticked).toHaveLength(2);
      expectPhrase(s.row(s.subs[0]), "Review", "Reading b.py");
    },
  ));

  t("the view does not redraw when a new tool call makes the phrase it already has", () => reviewed(
    mount, lines(read("/a/b.py")),
    async (_row, s) => {
      await appendFile(s.log(s.subs[0]), lines(result("ok"), read("/other/b.py")));
      expect(await redraws(s)).toBe(0);
      expect(s.ticked).toHaveLength(2);
      expectPhrase(s.row(s.subs[0]), "Review", "Reading b.py");
    },
  ));

  t("the view does not redraw when a tick finds nothing for a subagent that has no phrase", () => scene(mount, [
    { id: A, title: "Review" }, { id: B, title: "Quiet", log: lines(said("Thinking about it")) },
  ], async s => {
    expect(await redraws(s)).toBe(0);
    expect(s.ticked).toHaveLength(1);
    expectPlain(s.row(s.subs[0]), "Review");
    expectPlain(s.row(s.subs[1]), "Quiet");
  }));


  t("rendering alone runs no activity exec", () => scene(mount, [{ id: A, title: "Review", log: lines(read("/a/b.py")) }], async s => {
    for (let i = 0; i < 5; i++) {
      s.m.rows();
    }
    await s.m.settle();
    expect(s.ticked).toHaveLength(0);
    await s.tick();
    expect(s.ticked).toHaveLength(1);
    for (let i = 0; i < 5; i++) {
      s.m.rows();
    }
    expect(s.ticked).toHaveLength(1);
  }));

  t("a tick before the subagent's meta lookup is done shows nothing and breaks nothing", () => scene(mount, [
    { id: A, title: "Review", log: lines(read("/a/b.py")) },
  ], async s => {
    await s.tick();
    expectPlain(s.row(s.subs[0]), "Review");
    await s.m.lookup();
    s.base = s.m.calls.length;
    await s.tick();
    expectPhrase(s.row(s.subs[0]), "Review", "Reading b.py");
  }, { lookup: false }));

  // ---- What a subagent leaves behind when it is gone.

  // A tick asks about the subagents terminals() holds as it fires: a block that is not shown renders nothing, and its
  // timer runs on. The cases where "no render saw it go" are the ones a mod that drops what it knew only while
  // rendering gets wrong.
  const AFTER: [string, boolean][] = [["a render saw it go", true], ["no render saw it go", false]];
  for (const [when, rendered] of AFTER) {
    t(`a tick leaves a subagent whose record is gone out of its exec when ${when}`, () => scene(mount, [
      { id: A, title: "Review", log: lines(read("/a/b.py")) }, control(),
    ], async s => {
      await s.tick();
      s.dropRecord(s.subs[0]);
      await tickAfterChange(s, rendered);
      expect(s.ticked).toHaveLength(2);
      expect(brief(s.ticked[1])).not.toContain(A);
      expect(brief(s.ticked[1])).toContain(CONTROL_ID);
    }));

    t(`a tick runs no exec for a terminal that is gone when ${when}`, () => scene(mount, [
      { id: A, title: "Review", log: lines(read("/a/b.py")) },
    ], async s => {
      await s.tick();
      s.dropTerm("t1");
      await tickAfterChange(s, rendered);
      expect(s.ticked).toHaveLength(1);
    }, { extra: [{ address: "t2", app: "claude-code", records: {} }] }));
  }

  // The transcript changes while the record is gone, so that a phrase the row shows on its return is the old one or
  // the new one: it must be the new one, from a tick, and not the old one before.
  t("a subagent whose record went and came back shows no phrase until a tick looks again", () => scene(mount, [
    { id: A, title: "Review", log: lines(read("/a/first.py")) }, control(),
  ], async s => {
    await s.tick();
    expectPhrase(s.row(s.subs[0]), "Review", "Reading first.py");
    s.dropRecord(s.subs[0]);
    await s.tick();
    await appendFile(s.log(s.subs[0]), lines(result("ok"), edit("/a/second.py")));
    s.addRecord(s.subs[0]);
    expectPlain(s.row(s.subs[0]), "Review");
    await s.m.lookup();
    await s.tick();
    expectPhrase(s.row(s.subs[0]), "Review", "Editing second.py");
  }));

  t("a terminal that went and came back shows no phrase for its subagent until a tick looks again", () => scene(mount, [
    { id: A, title: "Review", log: lines(read("/a/first.py")) }, control("t2"),
  ], async s => {
    await s.tick();
    expectPhrase(s.row(s.subs[0]), "Review", "Reading first.py");
    const term = s.dropTerm("t1");
    await s.tick();
    await appendFile(s.log(s.subs[0]), lines(result("ok"), edit("/a/second.py")));
    s.returnTerm(term, s.subs[0]);
    expectPlain(s.row(s.subs[0]), "Review");
    await s.m.lookup();
    await s.tick();
    expectPhrase(s.row(s.subs[0]), "Review", "Editing second.py");
  }));

  // The look that was in flight when its subagent went reads the files as they are when it runs, so what it brings is
  // what the transcript said then. Beyond the three outcomes the contract names: drop this case if a result for a
  // gone subagent may stay until the id returns.
  t("a phrase that arrives after its subagent is gone is not shown when the id comes back", () => scene(mount, [
    { id: A, title: "Review", log: lines(read("/a/first.py")) }, control(),
  ], async s => {
    s.shell.mode = "hold";
    await s.m.fire();
    s.dropRecord(s.subs[0]);
    s.m.rows();
    s.shell.mode = "real";
    s.shell.deliver();
    await s.m.settle();
    await appendFile(s.log(s.subs[0]), lines(result("ok"), edit("/a/second.py")));
    s.addRecord(s.subs[0]);
    expectPlain(s.row(s.subs[0]), "Review");
    await s.m.lookup();
    await s.tick();
    expectPhrase(s.row(s.subs[0]), "Review", "Editing second.py");
  }));

  // A terminal's meta and tries go with it: the six looks that found no meta file are not held against its return.
  const GAVE_UP: Sub[] = [{ id: A, title: "Review", meta: null, log: lines(read("/a/b.py")) }, control("t2")];

  t("a terminal that went and came back is looked up again, though its subagent was given up on before", () => scene(
    mount, GAVE_UP, async s => {
      expectPlain(s.row(s.subs[0]), "Review");
      const term = s.dropTerm("t1");
      await s.tick();
      await put(s.meta(s.subs[0]), JSON.stringify({ description: "Meta 1", spawnDepth: 1 }));
      s.returnTerm(term, s.subs[0]);
      s.m.rows();
      await s.m.lookup();
      await s.tick();
      expectPhrase(s.row(s.subs[0]), "Review", "Reading b.py");
    },
  ));

  t("a terminal that went and came back gets six fresh looks for a subagent whose files it cannot find", () => scene(
    mount, GAVE_UP, async s => {
      const term = s.dropTerm("t1");
      await s.tick();
      s.returnTerm(term, s.subs[0]);
      const before = s.m.calls.length;
      s.m.rows();
      await s.m.lookup();
      expect(s.m.calls.length - before).toBe(6);
    },
  ));

  // ---- A meta lookup that goes wrong does not leave its agent unlooked for good.

  for (const [what, fault] of FIRST_LOOKS) {
    t(`a subagent whose first meta lookup meets ${what} is looked up again by a later render`, () => scene(mount, [
      { id: A, title: "Review", log: lines(read("/a/b.py")) },
    ], async s => {
      s.shell.next = fault;
      await s.m.lookupAnyway();
      s.m.rows();
      await s.m.lookupAnyway();
      await s.tick();
      expectPhrase(s.row(s.subs[0]), "Review", "Reading b.py");
    }, { lookup: false }));
  }

  // ---- It follows the transcript from tick to tick.

  t("a call written between ticks replaces the phrase", () => reviewed(mount, lines(read("/a/first.py")), async (row, s) => {
    expectPhrase(row, "Review", "Reading first.py");
    await appendFile(s.log(s.subs[0]), lines(result("ok"), edit("/a/second.py")));
    await s.tick();
    expectPhrase(s.row(s.subs[0]), "Review", "Editing second.py");
  }));

  t("a transcript that was not there at one tick shows once it is", () => scene(mount, [{ id: A, title: "Review" }], async s => {
    await s.tick();
    expectPlain(s.row(s.subs[0]), "Review");
    await put(s.log(s.subs[0]), lines(read("/a/late.py")));
    await s.tick();
    expectPhrase(s.row(s.subs[0]), "Review", "Reading late.py");
  }));

  t("a line that is half written at one tick counts once it is whole at the next", () => reviewed(
    mount, lines(read("/a/older.py")) + read("/a/newest.py").slice(0, 200),
    async (row, s) => {
      expectPhrase(row, "Review", "Reading older.py");
      await appendFile(s.log(s.subs[0]), read("/a/newest.py").slice(200) + "\n");
      await s.tick();
      expectPhrase(s.row(s.subs[0]), "Review", "Reading newest.py");
    },
  ));

  // While the record works, a lookup that finds nothing leaves what the row showed.
  const FAILS: [string, (s: Scene) => Promise<void>][] = [
    ["its call is more than 512 KB back", s => appendFile(s.log(s.subs[0]), pad(700_000))],
    ["its transcript is gone", s => rm(s.log(s.subs[0]))],
    ["the shell fails", async s => { s.shell.mode = "reject"; }],
  ];
  for (const [what, spoil] of FAILS) {
    t(`keeps the last phrase while the record works and ${what}, and shows no error`, () => reviewed(mount, lines(read("/near/kept.py")), async (row, s) => {
      expectPhrase(row, "Review", "Reading kept.py");
      await spoil(s);
      await s.tick();
      expectPhrase(s.row(s.subs[0]), "Review", "Reading kept.py");
      expect(s.row(s.subs[0]).blob).not.toContain("boom");
    }));
  }

  for (const [what, spoil] of FAILS) {
    t(`the view does not redraw when a tick finds nothing new because ${what}`, () => reviewed(
      mount, lines(read("/near/kept.py")),
      async (_row, s) => {
        await spoil(s);
        expect(await redraws(s)).toBe(0);
        expect(s.ticked).toHaveLength(2);
        expectPhrase(s.row(s.subs[0]), "Review", "Reading kept.py");
      },
    ));
  }

  t("a shell that fails shows nothing and no error, and the next tick looks again", () => scene(mount, [
    { id: A, title: "Review", log: lines(read("/a/b.py")) }, control(),
  ], async s => {
    s.shell.mode = "reject";
    await s.tick();
    expect(s.ticked).toHaveLength(1);
    expectPlain(s.row(s.subs[0]), "Review");
    expect(s.row(s.subs[0]).blob).not.toContain("boom");
    s.shell.mode = "real";
    await s.tick();
    expect(s.ticked).toHaveLength(2);
    expectPhrase(s.row(s.subs[0]), "Review", "Reading b.py");
    expectPhrase(s.row(s.subs[1]), "Control", "Reading control.py");
  }));

  t("drops the phrase once the meta file says the subagent finished", () => reviewed(mount, lines(read("/a/b.py")), async (row, s) => {
    expectPhrase(row, "Review", "Reading b.py");
    await put(s.meta(s.subs[0]), JSON.stringify({ description: "Meta 1", spawnDepth: 1, finished: true }));
    await s.tick();
    expectPlain(s.row(s.subs[0]), "Review");
  }));
}
