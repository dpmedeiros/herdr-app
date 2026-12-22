import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { THEME, defineActivityTests, driver, type Exec as ActivityExec, type Mounted, type Term as ActivityTerm, type Win } from "./helper-activity";

const source = (await readFile(new URL("../defaults/mods/sheet-side/agents.js", import.meta.url), "utf8"))
  .replace(/^import .*;\n/gm, "").replace(/^export /gm, "");

// Each call is kept as [method, ...args], with an object argument as its type: what a style or a tooltip said.
function element() {
  const node = { id: "", children: [] as any[], calls: [] as unknown[][] };
  const el: any = new Proxy(node, { get: (_, method) => {
    if (method === "node") return node;
    return (...args: any[]) => {
      node.calls.push([String(method), ...args.map(arg => arg === null || typeof arg !== "object" && typeof arg !== "function" ? arg : typeof arg)]);
      if (method === "id") node.id = args[0];
      if (method === "on_click") (node as any).click = args[0];
      if (method === "spin") (node as any).spin = true;
      if (method === "child") node.children.push(args[0]?.node ?? args[0]);
      if (method === "children") node.children.push(...args[0].map((child: any) => child?.node ?? child));
      if (method === "when" && args[0]) args[1](el);
      return el;
    };
  } });
  return el;
}

function textOf(node: any): string {
  return typeof node === "string" ? node : (node?.children ?? []).map(textOf).join(" ");
}

// A working helper shows a spinner; an idle one does not.
function spins(node: any): boolean {
  return Boolean(node.spin) || (node.children ?? []).some((child: any) => typeof child !== "string" && spins(child));
}

// A helper row as [name, depth, status]: each tree line is an empty div before the name and the mark.
function helperRow(node: any) {
  const depth = node.children.filter((child: any) => typeof child !== "string" && child.children.length === 0).length;
  return [textOf(node).trim(), depth, spins(node) ? "working" : "idle"];
}

const REVIEW = "a1111111111111111";
const trust = { "startup/trust": { app: "codex", state: "blocked", title: "Trust this folder?" } };

// A terminal carries `foreground: { pid: 7 }` unless the test sets it, `undefined` included.
type Term = {
  address: string; app: string; parent?: string; status?: string; records?: Record<string, unknown>; foreground?: unknown;
};
type Exec = (...args: any[]) => Promise<{ stdout: string }>;

// The sidebar's agent list (priority, idle open) as it renders live terminals with records:
// which section each agent sits in, each row's text, and what clicking a row runs. `helpers` are the
// subagent rows in order; `lookup()` runs the background lookups the render spawned and `again()` renders
// once more, as the sidebar does after one. `calls` are the exec calls the lookups made.
// Terminals with a parent are pane-less `hc run` helpers. `opts` is for the live-activity cases: the theme the rows are
// drawn with, the window the mod asks about, whether the list is built as the app builds it (not as `herdr-app check`
// does), and the cx the mod is built with (whose timers and tasks the case then drives).
type RenderOptions = { theme?: object; window?: () => unknown; persist?: boolean; cx?: any };
function render(terms: Term[], rail = false, exec: Exec = async () => ({ stdout: "" }), opts: RenderOptions = {}) {
  const program = { name: "Agent", key: "agent", agent: true };
  // Read at each call, as the app's data is: a case that takes a terminal out of `terms` takes its agent out too.
  function listed() {
    return terms.filter(k => !k.parent).map((k, i) => ({
      address: k.address, pane: `p-${k.address}`, tab: `tab-${k.address}`, space: "s1", space_name: "Project",
      program, title: `Task ${k.address}`, status: k.status ?? "idle", seq: i,
    }));
  }
  const runs: unknown[][] = [];
  const calls: unknown[][] = [];
  const spawned: ((cx: unknown) => Promise<void>)[] = [];
  const globals = {
    agents: listed,
    terminals: () => terms.map(k => ({ address: k.address, parent: k.parent ?? null, state: "live", status: k.status ?? "idle", program, labels: {}, report: { app: k.app }, foreground: "foreground" in k ? k.foreground : { pid: 7 }, records: k.records ?? {} })),
    panes: () => listed().map(a => ({ tab: a.tab, terminal: a.address, program, title: a.title })), focused: () => null,
    spaces: () => [{ tabs: listed().map(a => ({ id: a.tab, name: a.title, named: true })) }],
    hc: async () => ({ code: 0 }), run: (...args: unknown[]) => runs.push(args), shared: () => null,
    setAgentOrder() {}, window: opts.window ?? (() => null), layoutOptions: () => ({}),
    exec: (...args: unknown[]) => { calls.push(args); return exec(...args); },
    div: element, image: element, svg: element, h_flex: element, v_flex: element,
    localStorage: { getItem: (key: string) => key === "idle.open" ? "true" : null, setItem() {} },
  };
  const AgentList = new Function(...Object.keys(globals), `${source}\nreturn AgentList;`)(...Object.values(globals));
  const cx = opts.cx ?? { spawn: (body: (cx: unknown) => Promise<void>) => spawned.push(body), notify() {}, sleep: async () => {}, timer: { every() {}, after() {} } };
  const agentList = new AgentList(cx, opts.persist ?? false);
  const view = () => {
    const section = new Map<string, string>();
    const texts = new Map<string, string>();
    const clicks = new Map<string, () => void>();
    const helpers: unknown[][] = [];
    // Every record's row, by the record's address, as the node the mod drew.
    const records = new Map<string, any>();
    let current = "";
    const walk = (node: any) => {
      if (node?.id?.startsWith("agent-section-")) current = ["Needs you", "Done", "Working", "Idle"].find(label => textOf(node).includes(label))!;
      if (/^agent-t/.test(node?.id ?? "")) section.set(node.id.slice(6), current);
      if (/^(agent|helper)-t/.test(node?.id ?? "")) { texts.set(node.id, textOf(node)); clicks.set(node.id, node.click); }
      if (/^helper-t/.test(node?.id ?? "")) helpers.push(helperRow(node));
      // helper-<agent>-<record's address>, and a record's address is <terminal>#<id>.
      if (/^helper-(?!fold-).*#/.test(node?.id ?? "")) records.set(/([^-#]*#[^-]*)$/.exec(node.id)![1], node);
      (node?.children ?? []).forEach(walk);
    };
    agentList.rows(opts.theme ?? {}, rail, cx).forEach((row: any) => walk(row.node));
    return { section, texts, clicks, helpers, records };
  };
  let ran = 0;
  const lookup = async () => { while (ran < spawned.length) await spawned[ran++](cx); };
  return { ...view(), runs, spawned, calls, lookup, again: view };
}

test("the sidebar lists an agent's subagent records under it, and a row goes to the agent", () => {
  const { section, texts, clicks, runs, spawned } = render([{ address: "t1", app: "claude-code", records: { [REVIEW]: { app: "claude-code", state: "working", title: "Review" } } }]);
  expect(section.get("t1")).toBe("Working");
  expect(texts.get(`helper-t1-t1#${REVIEW}`)).toContain("Review");
  clicks.get(`helper-t1-t1#${REVIEW}`)!();
  expect(runs).toEqual([["pane.focus", { terminal: "t1" }]]);
  // Who started it is looked up once, in the background.
  expect(spawned).toHaveLength(1);
});

test("the sidebar shows only sub-agent records, judged by the app that sent them", () => {
  // Claude Code's background shell and Codex's startup dialog get no row; a shell does not say Working.
  const { section, texts } = render([
    { address: "t1", app: "claude-code", records: { b1ri45apb: { app: "claude-code", state: "working", title: "npm run dev" } } },
    { address: "t2", app: "codex", records: { "startup/update": { app: "codex", state: "working", title: "Updating" } } },
    { address: "t3", app: "hermes", records: { "helper/1": { state: "working", title: "Research" } } },
  ]);
  expect(section.get("t1")).toBe("Idle");
  expect(section.get("t2")).toBe("Idle");
  expect(section.get("t3")).toBe("Working");
  expect([...texts.keys()].filter(id => id.startsWith("helper-"))).toEqual(["helper-t3-t3#helper/1"]);
});

test("a hidden record that waits for the user keeps its idle agent, and the agent above it, under Needs you", () => {
  const own = render([{ address: "t1", app: "codex", records: trust }]);
  expect(own.section.get("t1")).toBe("Needs you");
  expect([...own.texts.keys()]).toEqual(["agent-t1"]);
  const child = render([{ address: "t1", app: "claude-code" }, { address: "t3", app: "codex", parent: "t1", records: trust }]);
  expect(child.section.get("t1")).toBe("Needs you");
  expect(child.texts.get("helper-t1-t3")).toContain("!");
  // The rail says so too.
  expect(render([{ address: "t1", app: "codex", records: trust }], true).texts.get("agent-t1")).toContain("!");
});

// The lookup run for real, against a throwaway HOME laid out like Claude Code's folders on the machine where the bug
// showed: the agent (pid 7) names the session `current`, whose folder holds only an unrelated subagent, but its session
// id changed mid-process, so its newer subagents write under `earlier`. `.claudew` is a second config folder.
const CURRENT = ".claude/projects/-work/current";
const EARLIER = ".claude/projects/-work/earlier";
const OTHER_CONFIG = ".claudew/projects/-other/s2";
const metaAt = (folder: string, id: string) => `${folder}/subagents/agent-${id}.meta.json`;
const UNRELATED = "a0000000000000000";
const STALE = "acabb6b12fd76869f"; // an id that kept its raw name on that machine
const GRAND = "a3333333333333333";
const PARENT = "a4444444444444444";
const CHILD = "a5555555555555555";
const SIBLING = "a6666666666666666";
const LOST = "a7777777777777777"; // its file exists nowhere
const IN_EARLIER = "a8888888888888888";
const IN_OTHER = "a9999999999999999";
const IN_CURRENT = "aaaaaaaaaaaaaaaaa";
// A subagent record with no title: its row is named by its meta file.
const untitled = { app: "claude-code", state: "working" };

async function writeTree(home: string, tree: Record<string, object>) {
  for (const [path, json] of Object.entries(tree)) {
    await mkdir(dirname(join(home, path)), { recursive: true });
    await writeFile(join(home, path), JSON.stringify(json));
  }
}

// Runs `body` with a throwaway HOME holding the pid file, the unrelated subagent and `files`; removes it afterwards.
async function inHome(files: Record<string, object>, body: (home: string) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), "herdr-sheet-side-"));
  try {
    await writeTree(home, {
      ".claude/sessions/7.json": { pid: 7, sessionId: "current" },
      [metaAt(CURRENT, UNRELATED)]: { description: "Unrelated", spawnDepth: 1 },
      ...files,
    });
    await body(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

// `exec` as the mod calls it, run for real with `home` as the person's HOME. A command that exits non-zero still
// hands back what it printed, as the mod's exec does.
function shellIn(home: string): Exec {
  const env: Record<string, string | undefined> = { ...process.env, HOME: home };
  delete env.CLAUDE_CONFIG_DIR; // a script that honored it would reach the real config folder
  return (cmd: string, args: string[]) => new Promise<{ stdout: string }>(resolve => {
    execFile(cmd, args, { env }, (_error, stdout) => resolve({ stdout: stdout ?? "" }));
  });
}

// Where a subagent's meta file sits. The first row is the one place the lookup has always looked: the control that
// shows the shell, the HOME, the fixture and the parsing work, so that a failure in the other rows is the missed file.
const SITES: [string, string][] = [
  ["the session folder the process names", CURRENT],
  ["an earlier session folder than the process names", EARLIER],
  ["another config folder", OTHER_CONFIG],
];

// With the shell stubbed: the rows a meta file's `parentAgentId` makes, and how helperRow() reads them.
test("the sidebar nests a subagent under the one its meta file names, a dropped parent as an idle row above it", async () => {
  const file = (id: string, json: object) => `/home/u/.claude/projects/-w/s1/subagents/agent-${id}.meta.json:${JSON.stringify(json)}`;
  const stdout = [
    file(GRAND, { description: "Audit the cache", spawnDepth: 1 }),
    file(PARENT, { description: "Check eviction", parentAgentId: GRAND, spawnDepth: 2 }),
    file(CHILD, { description: "Read the log", parentAgentId: PARENT, spawnDepth: 3 }),
  ].join("\n") + "\n";
  const view = render([{ address: "t1", app: "claude-code", records: { [CHILD]: untitled } }], false, async () => ({ stdout }));
  expect(view.helpers).toEqual([[CHILD, 1, "working"]]);
  await view.lookup();
  expect(view.again().helpers).toEqual([["Audit the cache", 1, "idle"], ["Check eviction", 2, "idle"], ["Read the log", 3, "working"]]);
});

for (const [site, folder] of SITES) test(`the sidebar names a subagent without a title by its meta file in ${site}`, () => inHome(
  { [metaAt(folder, STALE)]: { description: "Check the cache", spawnDepth: 1 } },
  async home => {
    const view = render([{ address: "t1", app: "claude-code", records: { [STALE]: untitled } }], false, shellIn(home));
    expect(view.helpers).toEqual([[STALE, 1, "working"]]);
    await view.lookup();
    expect(view.again().helpers).toEqual([["Check the cache", 1, "working"]]);
    expect(view.calls).toHaveLength(1);
    expect(view.spawned).toHaveLength(1);
  }));

test("the sidebar looks a subagent up even when its agent's terminal reports no pid", () => inHome(
  { [metaAt(EARLIER, STALE)]: { description: "Check the cache", spawnDepth: 1 } },
  async home => {
    const t1: Term = { address: "t1", app: "claude-code", records: { [STALE]: untitled }, foreground: undefined };
    const view = render([t1], false, shellIn(home));
    await view.lookup();
    expect(view.calls).toHaveLength(1);
    expect(view.again().helpers).toEqual([["Check the cache", 1, "working"]]);
  }));

// The nesting is read from the same lookup, so it is checked where the lookup used to miss: not in the first row's folder.
for (const [site, folder] of SITES.slice(1)) test(`the sidebar nests a dropped parent and grandparent, named from the folder of the subagent's file, in ${site}`, () => inHome({
  [metaAt(folder, GRAND)]: { description: "Audit the cache", spawnDepth: 1 },
  [metaAt(folder, PARENT)]: { description: "Check eviction", parentAgentId: GRAND, spawnDepth: 2 },
  [metaAt(folder, CHILD)]: { description: "Read the log", parentAgentId: PARENT, spawnDepth: 3 },
}, async home => {
  // Claude Code reports only the one still working: its parent and grandparent wait on it.
  const view = render([{ address: "t1", app: "claude-code", records: { [CHILD]: untitled } }], false, shellIn(home));
  expect(view.helpers).toEqual([[CHILD, 1, "working"]]);
  await view.lookup();
  expect(view.again().helpers).toEqual([["Audit the cache", 1, "idle"], ["Check eviction", 2, "idle"], ["Read the log", 3, "working"]]);
  expect(view.calls).toHaveLength(1);
}));

test("the sidebar reads every meta file of the folder in one go: a sibling that shows up later needs no look", () => inHome({
  [metaAt(EARLIER, CHILD)]: { description: "Read the log", spawnDepth: 1 },
  [metaAt(EARLIER, SIBLING)]: { description: "Run the linter", spawnDepth: 1 },
}, async home => {
  const t1: Term = { address: "t1", app: "claude-code", records: { [CHILD]: untitled } };
  const view = render([t1], false, shellIn(home));
  await view.lookup();
  t1.records = { [CHILD]: untitled, [SIBLING]: untitled };
  expect(view.again().helpers).toEqual([["Read the log", 1, "working"], ["Run the linter", 1, "working"]]);
  expect(view.spawned).toHaveLength(1);
  expect(view.calls).toHaveLength(1);
}));

test("the sidebar looks several unknown subagents of one agent up in one exec call, wherever their files sit", () => inHome({
  [metaAt(EARLIER, IN_EARLIER)]: { description: "Check the cache", spawnDepth: 1 },
  [metaAt(OTHER_CONFIG, IN_OTHER)]: { description: "Read the log", spawnDepth: 1 },
  [metaAt(CURRENT, IN_CURRENT)]: { description: "Run the linter", spawnDepth: 1 },
}, async home => {
  const ids = [IN_EARLIER, IN_OTHER, IN_CURRENT];
  const view = render([{ address: "t1", app: "claude-code", records: Object.fromEntries(ids.map(id => [id, untitled])) }], false, shellIn(home));
  await view.lookup();
  expect(view.again().helpers).toEqual([["Check the cache", 1, "working"], ["Read the log", 1, "working"], ["Run the linter", 1, "working"]]);
  expect(view.calls).toHaveLength(1);
  // After the script and its $0 ("sh") come the ids, in no fixed order; the agent's pid is not among them.
  const args = view.calls[0][1] as string[];
  expect(args[2]).toBe("sh");
  expect(args.slice(3).sort()).toEqual([...ids].sort());
}));

test("of two unknown subagents, the sidebar keeps the name of the one whose file is found while the other gets its six looks", () => inHome(
  { [metaAt(EARLIER, IN_EARLIER)]: { description: "Check the cache", spawnDepth: 1 } },
  async home => {
    const shell = shellIn(home);
    // Each look begins by reading the rows the looks before it left.
    const before: unknown[] = [];
    const records = { [IN_EARLIER]: untitled, [LOST]: untitled };
    const view = render([{ address: "t1", app: "claude-code", records }], false, (...args: [string, string[]]) => {
      before.push(view.again().helpers);
      return shell(...args);
    });
    await view.lookup();
    const named = [["Check the cache", 1, "working"], [LOST, 1, "working"]];
    expect(before[0]).toEqual([[IN_EARLIER, 1, "working"], [LOST, 1, "working"]]);
    expect(before.slice(1)).toEqual(Array(5).fill(named));
    expect(view.calls).toHaveLength(6);
    expect(view.again().helpers).toEqual(named);
    expect(view.spawned).toHaveLength(1);
  }));

test("a subagent whose file exists nowhere gets six looks in the sidebar, then stays directly under its agent; a shell is never looked up", () => inHome({
  [metaAt(EARLIER, IN_EARLIER)]: { description: "Check the cache", spawnDepth: 1 },
  [metaAt(OTHER_CONFIG, IN_OTHER)]: { description: "Read the log", spawnDepth: 1 },
}, async home => {
  const shell = "b1ri45apb";
  const records = { [LOST]: untitled, [shell]: { app: "claude-code", state: "working", title: "npm run dev" } };
  const view = render([{ address: "t1", app: "claude-code", records }], false, shellIn(home));
  await view.lookup();
  expect(view.calls).toHaveLength(6);
  expect(view.again().helpers).toEqual([[LOST, 1, "working"]]);
  expect(view.spawned).toHaveLength(1);
  for (const call of view.calls) expect(call.flat()).not.toContain(shell);
}));

// The live activity of a working subagent: the cases are in helper-activity.ts, shared with the Agents mod.
// The list is built as the app builds it (persist), over terminals that the cases change between renders.
function mountAgentList({ terms, exec, window }: { terms: ActivityTerm[]; exec: ActivityExec; window: () => Win }): Mounted {
  const { cx, exec: counted, api } = driver(exec);
  const view = render(terms, false, counted, { theme: THEME, window, persist: true, cx });
  return { ...api, rows: () => view.again().records };
}

defineActivityTests("the sidebar", mountAgentList);
