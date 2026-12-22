// Agents in grouped or priority views; parents take their most urgent sub-agent's place.
// The sub-agents an agent runs inside its own process are listed too: Claude Code and
// Hermes report each as an OSC 7501 record, which terminals() carries as `records`. Each
// sub-agent record gets a row under its agent, and a subagent started by another subagent
// sits under that one.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { agents, terminals, panes, focused, spaces, run, theme, shared, setShared, setAgentOrder, openOverlay, closeOverlay, props, window, layout, exec } from "herdr";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// To the rail (on macOS wide enough for the traffic lights), or back to the width it had.
function toggleSidebar() {
  const width = find(layout(), "sidebar")?.size?.px;
  if (!narrow()) setShared("sidebar.width", width);
  // Mods edited before the rail went by width still read the flag.
  setShared("sidebar.collapsed", !narrow());
  run("layout.resize", { id: "sidebar", px: narrow() ? (shared("sidebar.width") ?? 268) : window()?.platform === "macos" ? 76 : 44 });
}

// Drops what an agent puts before its title: a status glyph or spinner and the separator
// after it ("✦  Working", "⠋ - Thinking"), and Codex's blinking "[ ! ] " / "[ . ] " mark.
// Stops at an opening bracket or quote, so a title that starts with one ("[web] login") keeps it,
// and at an emoji ("🔴 login", "❤️ deploy"), except for known status marks.
const clean = (s) => (s ?? "").replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();

function leadPanes(all) {
  const leads = new Map();
  for (const p of all) {
    if (!p.terminal) continue;
    const current = leads.get(p.tab);
    // First agent, else first focused terminal, else first terminal in the tab.
    if (!current || (!current.program?.agent && (p.program?.agent || (!current.focused && p.focused)))) leads.set(p.tab, p);
  }
  return leads;
}

function title(tab, l) {
  const prog = l?.program?.name;
  const live = clean(l?.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((l?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== (l?.terminal ?? l?.address) && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== l?.program?.key;
  return (tab.name === prog || !tab.named) && telling ? live : tab.name;
}
const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
// A sub-agent without a pane isn't in agents(): its raw word, error counting as
// blocked. It's never done: it reports to its parent, and the parent's done is the news.
// A kept sub-agent (one with a pane) is in agents() too: it keeps its own status, done included.
const kidStatus = (k, listed) => {
  if (listed.has(k.address)) return listed.get(k.address);
  const s = k.status;
  return s === "error" ? "blocked" : s === "done" ? "idle" : s;
};
// Records are flat: who started a subagent is only in the file Claude Code keeps per subagent
// (`parentAgentId` in agent-<id>.meta.json, beside the session's transcript). Undocumented, so
// when it's missing or changes the rows still show, all directly under the agent.
// The file is found by subagent id, not through the session the process reports: the transcript
// folder is not always that session's, because the id can change during the process's life.
// $@ are the subagent ids. Prints `path:json` for every subagent in the folder of each id's file,
// once per folder, so a parent and a sibling are named by the same look.
const META = `nl='\n'; seen=$nl
for id; do
case "$id" in ''|*[!0-9A-Za-z]*) continue;; esac
for f in "$HOME"/.claude*/projects/*/*/subagents/agent-"$id".meta.json; do
[ -f "$f" ] || continue
d=$(dirname "$f")
case "$seen" in *"$nl$d$nl"*) continue;; esac
seen=$seen$d$nl
grep -H . "$d"/agent-*.meta.json 2>/dev/null
done
done; true`;
// Claude Code's subagent ids; a background shell's record has a short id and no file.
const SUBAGENT = /^a[0-9a-f]{12,}$/;
// Which records are sub-agents, by the app that sent them: a record has no field that says so.
// Claude Code also reports each background shell and monitor (ids like b1ri45apb), Codex only
// its startup dialogs (startup/trust), Pi nothing below its root; Hermes only its helpers.
const SUBAGENT_RECORDS = new Map([
  ["claude-code", (id) => SUBAGENT.test(id)],
  ["hermes", () => true],
]);
const subagentRecord = (app, id) => SUBAGENT_RECORDS.get(app)?.(id) ?? false;

// What a working subagent does now: its last complete tool call, read from the end of its transcript.
// $@ are the subagents' file stems: the path of agent-<id>, to which .jsonl and .meta.json are added. Prints a line
// per transcript, led by its position in $@: alone when the meta file says the subagent finished, else the tool's
// name and its input's file_path, description and pattern, tab-separated and still JSON-escaped, which the mod
// turns into a phrase. Nothing else of the call is printed (a Bash command, an edit's text, written content and an
// agent's prompt can hold secrets), and nothing for a transcript that is missing, unreadable or has no tool call
// in its last 512 KB.
// A line is the call's only if its own top-level type is "assistant": a user, api-request or attachment line can
// quote or nest an assistant's, in a string or as an object. So awk walks the lines that mention tool_use, newest
// first, tracking brackets: it splits each at quotes, where a quote after an odd run of backslashes is escaped.
// The line the window cuts in half and a last line without its newline, which is still being written, are left out.
const ACTIVITY = String.raw`n=0
for stem; do
n=$((n+1))
meta=$stem.meta.json; log=$stem.jsonl
if [ -f "$meta" ] && grep -Eq '"finished"[[:space:]]*:[[:space:]]*true' "$meta"; then echo "$n"; continue; fi
[ -f "$log" ] && [ -r "$log" ] || continue
size=$(wc -c <"$log"); cut=0; [ $((size)) -gt 524288 ] && cut=1
open=0; [ -n "$(tail -c 1 "$log")" ] && open=1
tail -c 524288 "$log" | LC_ALL=C awk -v n="$n" -v cut="$cut" -v open="$open" '
function inblock() { return keys[1] == "message" && keys[2] == "content" && kind[3] == "a" }
function token(s) {
  if (kind[d] == "o" && ek[d]) { keys[d] = s; ek[d] = 0 }
  else if (d == 1) { if (keys[1] == "type") top = s }
  else if (d == 4 && kind[4] == "o" && inblock()) {
    if (keys[4] == "type") bt = s
    else if (keys[4] == "name") bn = s
  } else if (d == 5 && kind[5] == "o" && inblock() && keys[4] == "input") {
    if (keys[5] == "file_path") fp = s
    else if (keys[5] == "description") ds = s
    else if (keys[5] == "pattern") pt = s
  }
}
function structure(p,   j, c) {
  for (j = 1; j <= length(p); j++) {
    c = substr(p, j, 1)
    if (c == "{" || c == "[") {
      d++; kind[d] = (c == "{") ? "o" : "a"; ek[d] = (c == "{")
      if (d == 4 && c == "{" && inblock()) { bt = ""; bn = ""; fp = ""; ds = ""; pt = "" }
    } else if (c == "}" || c == "]") {
      if (d == 4 && c == "}" && inblock() && bt == "tool_use" && !found) { found = 1; fn = bn; ffp = fp; fds = ds; fpt = pt }
      d--
    } else if (c == "," && kind[d] == "o") ek[d] = 1
  }
}
function scan(line,   parts, np, i, str, instr, escaped) {
  d = 0; found = 0; top = ""
  split("", kind); split("", ek); split("", keys)
  np = split(line, parts, "\"")
  for (i = 1; i <= np; i++) {
    if (!instr) {
      structure(parts[i])
      if (i < np) { instr = 1; str = "" }
    } else {
      if (i == np) return 0
      escaped = match(parts[i], /\\+$/) && RLENGTH % 2 == 1
      if (length(str) < 2000) str = str parts[i] (escaped ? "\"" : "")
      if (escaped) continue
      instr = 0
      token(str)
    }
  }
  return found && top == "assistant" && d == 0
}
cut && NR == 1 { next }
/"tool_use"/ { cand[++nc] = $0; at[nc] = NR }
END {
  for (i = nc; i > 0; i--) {
    if (open && at[i] == NR) continue
    if (scan(cand[i])) { printf "%d\t%s\t%s\t%s\t%s\n", n, fn, ffp, fds, fpt; break }
  }
}'
done; true`;
const ACTIVITY_VERBS = new Map([["Read", "Reading"], ["Edit", "Editing"], ["Write", "Writing"]]);
const ACTIVITY_MAX = 120;

// The machine of an address (`vps/t7`), null for this computer.
function machineOf(address) {
  return address.includes("/") ? address.split("/")[0] : null;
}

// The ids of the records of a terminal that is live.
function recordIds(t) {
  return t.state === "live" && t.records && typeof t.records === "object" ? Object.keys(t.records) : [];
}

// The addresses ("<terminal>#<record id>") of every record the terminals hold.
function heldRecords(all) {
  return new Set(all.flatMap((t) => recordIds(t).map((id) => `${t.address}#${id}`)));
}

// The ids of the records of `t` that are working Claude Code subagents.
function workingSubagents(t) {
  return recordIds(t).filter((id) => t.records[id]?.state === "working" && subagentRecord(t.records[id].app ?? t.report?.app, id));
}

function unescapeJson(raw) {
  try { return JSON.parse(`"${raw}"`); } catch { return ""; }
}

// What the tool call does, in words that never include its command, text or prompt.
function toolPhrase({ name, file, description, pattern }) {
  const base = file.split(/[\\/]/).pop();
  if (name === "Bash") return description || "Running a command";
  if ((name === "Agent" || name === "Task") && description) return description;
  if (name === "Grep" && pattern) return `Searching for ${pattern}`;
  if (name === "Glob" && pattern) return `Finding ${pattern}`;
  if (ACTIVITY_VERBS.has(name) && base) return `${ACTIVITY_VERBS.get(name)} ${base}`;
  return `Using ${name}`;
}

// A newline becomes a space and the other control characters, an escape sequence among them, go.
function tidy(text) {
  return text.replace(/\n/g, " ").replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
}

// One line of at most ACTIVITY_MAX characters, safe to draw. Cut here and not in the shell, whose idea of a
// character depends on the locale.
function activityPhrase(tool) {
  const phrase = tidy(toolPhrase(tool)) || tidy(`Using ${tool.name}`);
  return phrase.slice(0, ACTIVITY_MAX).replace(/[\uD800-\uDBFF]$/, "");
}
const SORTS = [
  { id: "priority", label: "Priority", icon: "clock" },
  { id: "grouped", label: "Grouped by space", icon: "layers" },
];
const sortOf = () => SORTS.find((s) => s.id === shared("agents.sort")) ?? SORTS[0];
const SECTION = { 4: "Needs you", 3: "Done", 2: "Working", 1: "Idle" };
const SECTION_STATUS = { 4: "blocked", 3: "done", 2: "working" };

function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

// The agent's icon from the app's program table: a one-color glyph or a picture.
function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

export default class Agents extends View {
  init(_props, cx) {
    if (props()?.sortMenu) return;
    this.folded = new Set();
    // Each agent's last state and when it changed (ms), kept across restarts.
    try { this.changed = JSON.parse(localStorage.getItem("changed") ?? "{}"); } catch { this.changed = {}; }
    if (!this.changed || typeof this.changed !== "object" || Array.isArray(this.changed)) this.changed = {};
    try { this.pendingPins = JSON.parse(localStorage.getItem("pins") ?? "[]"); } catch { this.pendingPins = []; }
    if (!Array.isArray(this.pendingPins)) this.pendingPins = [];
    if (!this.pendingPins.length) localStorage.removeItem("pins");
    this.migratingPins = new Set();
    cx.timer.every(30000, (cx) => cx.notify());
    // "<agent address>#<record id>" -> { up, name }: read once per subagent, never polled.
    this.meta = new Map();
    this.tries = new Map();
    this.loading = new Set();
    this.recs = new Map();
    this.waits = new Set();
    // "<agent address>#<record id>" -> what that working subagent is doing, as the last look at its transcript said.
    this.activity = new Map();
    // The machines whose activity look has not come back: one at a time, so a slow machine is not piled onto.
    this.asking = new Set();
    cx.timer.every(4000, (cx) => this.poll(cx));
  }

  // Looks up the subagents of `address` that render() met for the first time. The file can
  // land a moment after the record does: look again, each time later.
  lookup(cx, address, job) {
    if (this.loading.has(address)) return;
    this.loading.add(address);
    cx.spawn(async (cx) => {
      // A look that throws must not leave the agent marked as loading: a later render looks again.
      try {
        for (let n = await this.loadMeta(address, job); n; n = await this.loadMeta(address, job)) {
          cx.notify();
          await cx.sleep(Math.min(500 * 2 ** (n - 1), 8000));
        }
      } finally {
        this.loading.delete(address);
        cx.notify();
      }
    });
  }

  // How many looks the least lucky of `ids` has had, 0 when none needs another.
  async loadMeta(address, { ids }) {
    const machine = machineOf(address);
    let out = "";
    try { out = (await exec("sh", ["-c", META, "sh", ...ids], { on: machine, timeout: 8000 })).stdout ?? ""; } catch {}
    for (const line of out.split("\n")) {
      // `stem` is where the subagent's files are: its transcript sits at stem.jsonl, beside this meta file.
      const m = /^(.+?agent-([0-9a-z]+))\.meta\.json:(\{.*\})\s*$/.exec(line);
      if (!m) continue;
      try {
        const j = JSON.parse(m[3]);
        this.meta.set(`${address}#${m[2]}`, { up: j.parentAgentId ?? null, name: j.description ?? null, stem: m[1] });
      } catch {}
    }
    let again = 0;
    for (const id of ids) {
      const key = `${address}#${id}`;
      if (this.meta.has(key)) continue;
      const n = (this.tries.get(key) ?? 0) + 1;
      this.tries.set(key, n);
      // Give up: the row stays, directly under its agent.
      if (n >= 6) this.meta.set(key, {});
      else again = Math.max(again, n);
    }
    return again;
  }

  // Every 4 s, while the window shows, asks each machine what its working subagents do. Only this timer starts
  // a look: rendering draws what the looks found. It goes by the terminals as they are now, not by what the last
  // render saw: a block that is not shown does not render, and its timer runs on.
  poll(cx) {
    const all = terminals();
    this.forget(all);
    if (!window()?.visible) return;
    for (const [machine, subs] of this.working(all)) {
      if (this.asking.has(machine)) continue;
      this.asking.add(machine);
      cx.spawn(async (cx) => {
        let changed = false;
        try { changed = await this.ask(machine, subs); } finally { this.asking.delete(machine); }
        if (changed) cx.notify();
      });
    }
  }

  // Lets go of what a subagent that is gone left: the phrase of a record that is gone, and, for a terminal that is
  // gone or not live, what the meta lookups knew of its subagents, so that its return looks them up afresh. The
  // meta of a gone record in a live terminal stays: the row of a parent that is not in the records is named by it.
  forget(all) {
    const held = heldRecords(all);
    const live = new Set(all.filter((t) => t.state === "live").map((t) => t.address));
    for (const address of this.activity.keys()) {
      if (!held.has(address)) this.activity.delete(address);
    }
    for (const key of [...this.meta.keys(), ...this.tries.keys()]) {
      if (live.has(key.split("#")[0])) continue;
      this.meta.delete(key);
      this.tries.delete(key);
    }
  }

  // The working subagents whose transcript is known, as { address, stem }, by the machine that holds it.
  working(all) {
    const byMachine = new Map();
    for (const t of all) {
      const subs = workingSubagents(t)
        .map((id) => ({ address: `${t.address}#${id}`, stem: this.meta.get(`${t.address}#${id}`)?.stem }))
        .filter((sub) => sub.stem);
      if (!subs.length) continue;
      const machine = machineOf(t.address);
      byMachine.set(machine, [...(byMachine.get(machine) ?? []), ...subs]);
    }
    return byMachine;
  }

  // One look, in one exec, at the transcripts of `subs` on `machine`. A phrase replaces the last one; a finished
  // subagent loses it; a look that finds nothing, or fails, leaves what the row shows; what it brings for a
  // subagent that is gone by then is dropped. Says whether any phrase was added, changed or removed.
  async ask(machine, subs) {
    let out = "";
    try { out = (await exec("sh", ["-c", ACTIVITY, "sh", ...subs.map((sub) => sub.stem)], { on: machine, timeout: 8000 })).stdout ?? ""; } catch {}
    const held = heldRecords(terminals());
    let changed = false;
    for (const line of out.split("\n")) {
      const [position, ...fields] = line.split("\t");
      const sub = subs[Number(position) - 1];
      if (!sub || !held.has(sub.address)) continue;
      if (!fields.length) {
        changed = this.activity.delete(sub.address) || changed;
      } else if (fields.length === 4) {
        const [name, file, description, pattern] = fields.map(unescapeJson);
        const phrase = activityPhrase({ name, file, description, pattern });
        changed = this.activity.get(sub.address) !== phrase || changed;
        this.activity.set(sub.address, phrase);
      }
    }
    return changed;
  }

  // Each agent's sub-agent records as rows shaped like terminals, so the tree, the fold count
  // and the priority sections treat them as they treat `hc run` sub-agents. Also notes in
  // `waits` the terminals with a record that gets no row but waits for the user, as a Codex
  // startup dialog does: it still puts its agent under Needs you, and never says Working.
  records(all, cx) {
    const out = new Map();
    this.waits = new Set();
    for (const t of all) {
      if (t.state !== "live" || !t.records || typeof t.records !== "object") continue;
      // Sub-agents only, each record judged by its own app.
      const app = (id) => t.records[id]?.app ?? t.report?.app;
      const every = Object.keys(t.records);
      const ids = every.filter((id) => subagentRecord(app(id), id));
      if (every.some((id) => !ids.includes(id) && t.records[id]?.state === "blocked")) this.waits.add(t.address);
      if (!ids.length) continue;
      const meta = (id) => this.meta.get(`${t.address}#${id}`);
      const node = (id, more) => ({ rec: true, owner: t.address, id, address: `${t.address}#${id}`, ...more });
      const nodes = new Map(ids.map((id) => {
        const r = t.records[id] ?? {};
        // Only work and a wait for the user count: a program may keep a finished or failed
        // run's record, and that must not hold its agent under Needs you.
        const status = r.state === "working" || r.state === "blocked" ? r.state : "idle";
        return [id, node(id, { name: r.title || meta(id)?.name || id, status, program: t.program })];
      }));
      for (const start of [...nodes.values()]) {
        let cur = start;
        for (let hop = 0; hop < 8; hop++) {
          const up = meta(cur.id)?.up;
          if (!up) break;
          cur.up = up;
          if (nodes.has(up)) break;
          // Claude Code can drop a subagent from the records while it waits on its own
          // subagent: keep it as an idle row so the child stays under it.
          cur = node(up, { ghost: true, name: meta(up)?.name || "subagent", status: "idle", program: t.program });
          nodes.set(up, cur);
        }
      }
      // Meta files that name each other as parent would leave their rows under no one:
      // cut each such cycle where the walk from one of its rows comes back to it.
      for (const start of nodes.values()) {
        const seen = new Set();
        for (let cur = nodes.get(start.up); cur && !seen.has(cur.id); cur = nodes.get(cur.up)) {
          if (cur === start) { start.up = null; break; }
          seen.add(cur.id);
        }
      }
      out.set(t.address, [...nodes.values()]);
      const unknown = ids.filter((id) => app(id) === "claude-code" && !this.meta.has(`${t.address}#${id}`));
      if (unknown.length) this.lookup(cx, t.address, { ids: unknown });
    }
    return out;
  }

  // Stamps agents whose state changed. Done and idle count as one: looking at a
  // finished agent turns done into idle, and looking isn't the agent doing anything.
  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const s = a.status === "done" ? "idle" : a.status;
      if (this.changed[a.address]?.s === s) continue;
      this.changed[a.address] = { s, at: now };
      dirty = true;
    }
    if (!dirty) return;
    // Gone and old: the list alone is empty right after a start.
    const listed = new Set(list.map((a) => a.address));
    for (const [k, c] of Object.entries(this.changed)) if (!listed.has(k) && now - c.at > 30 * 86400000) delete this.changed[k];
    localStorage.setItem("changed", JSON.stringify(this.changed));
  }

  // Keep offline pins until their terminal returns, and keep each pending until
  // core echoes the label so a failed write doesn't erase the old pin.
  migratePins(all) {
    const listed = new Map(all.filter((t) => t.state === "live").map((t) => [t.address, t]));
    const pending = this.pendingPins.filter((address) => {
      const terminal = listed.get(address);
      if (!terminal) return true;
      if (terminal.labels?.["herdr.pinned"]) return false;
      if (!this.migratingPins.has(address)) {
        this.migratingPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length === this.pendingPins.length) return;
    this.pendingPins = pending;
    if (pending.length) localStorage.setItem("pins", JSON.stringify(pending));
    else localStorage.removeItem("pins");
  }

  since(a) {
    return this.changed[a.address]?.at ?? 0;
  }

  // An idle agent whose hidden record waits for the user counts as blocked.
  own(a) {
    return a.status === "idle" && this.waits.has(a.address) ? "blocked" : a.status;
  }

  rank(a) {
    return RANK[this.own(a)] ?? 0;
  }

  // A sub-agent's status, its hidden record's wait for the user included.
  kid(k) {
    const s = kidStatus(k, this.listed);
    return s === "idle" && this.waits.has(k.address) ? "blocked" : s;
  }

  sortMenu(t) {
    const on = sortOf().id;
    return v_flex()
      .w_full()
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .child(div().px(8).pt(4).pb(6).text_size(11).text_color(t.dim).child("Sort agents"))
      .children(SORTS.map((s) => h_flex()
        .id(`sort-${s.id}`)
        .h(31)
        .px(8)
        .gap(9)
        .rounded(7)
        .items_center()
        .text_color(t.foreground)
        .hover((el) => el.bg(t.hover))
        .on_click(() => {
          setShared("agents.sort", s.id);
          closeOverlay(props().overlay);
        })
        .child(svg(`mods/workspace-chrome/${s.icon}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().child(s.label))
        .when(s.id === on, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(14).flex_none().text_color(t.foreground)))));
  }

  peek(addr) {
    run("terminal.peek", { terminal: addr });
  }

  // Live sub-agents of `addr` and its records, depth first, each with the tree lines in
  // front of it. `rec`: the record row whose own subagents are wanted.
  tree(all, addr, lead = [], rec = null) {
    const kids = rec
      ? (this.recs.get(rec.owner) ?? []).filter((n) => n.up === rec.id)
      : [...all.filter((k) => k.parent === addr && k.state === "live"), ...(this.recs.get(addr) ?? []).filter((n) => !n.up)];
    return kids.flatMap((k, i) => {
      const last = i === kids.length - 1;
      return [
        { t: k, lines: [...lead, last ? "└" : "├"] },
        ...this.tree(all, k.address, [...lead, last ? "" : "│"], k.rec ? k : null),
      ];
    });
  }

  subRow(t, s, shown, compact) {
    const k = s.t;
    const st = this.kid(k);
    const pic = icon(k.program, 14, t.foreground);
    const on = k.address === shown;
    const phrase = k.rec && st === "working" ? this.activity.get(k.address) : null;
    const name = div()
      .truncate()
      .when(!phrase, (el) => el.flex_1())
      .text_color(on ? t.foreground : k.ghost ? t.dim : t.muted)
      .child(k.name || k.template || k.program?.name || k.address);
    return h_flex()
      .id(`sub-${k.address}`)
      .pl(39)
      .pr(8)
      .rounded(8)
      .when(!phrase, (el) => el.h(26))
      .when(Boolean(phrase), (el) => el.min_h(26).py(2))
      .flex_none()
      .gap(0)
      .items_center()
      .text_size(12.5)
      .when(on, (el) => el.bg(t.raised))
      .hover((s) => s.bg(t.hover))
      .on_click(() => (k.rec ? run("pane.focus", { terminal: k.owner }) : this.listed.has(k.address) ? run("pane.focus", { terminal: k.address }) : this.peek(k.address)))
      .children(s.lines.map(l => div().self_start().mt(-4).w(9).h(17).mr(4).flex_none()
        .when(Boolean(l), el => el.border_l(1.5).border_color(t.input))
        .when(l === "└" || l === "├", el => el.border_b(1.5).rounded_bl(6))))
      .when(Boolean(pic), el => el.child(div().mr(8).child(pic)))
      .child(phrase
        ? v_flex().flex_1().min_w(0).child(name)
          .child(div().min_w(0).truncate().text_size(11).text_color(t.dim).tooltip(phrase).child(phrase))
        : name)
      .child(this.status(t, { status: st }, compact));
  }

  // compact: a ! for blocked where a header already says "Needs you".
  status(t, a, compact = false) {
    const color = t[a.status] ?? t.dim;
    if (a.status === "working") return svg("mods/workspace-chrome/spinner.svg").size(12).mx(1).flex_none().text_color(t.working).spin(900);
    if (a.status === "blocked" && compact) return div().size(14).flex_none().rounded(4).bg(t.blocked + "26").text_size(10.5).font_bold().text_color(t.blocked).flex().items_center().justify_center().child("!");
    if (a.status === "blocked") return div().flex_none().px(6).h(18).rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).flex().items_center().child("Needs you");
    // Idle: a ring; done: a dot.
    if (a.status === "idle") return div().size(7).mx(3).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim);
    return div().size(7).mx(3).flex_none().rounded(4).bg(a.status === "done" ? color : t.dim + "00");
  }

  render(cx) {
    const t = theme();
    if (props()?.sortMenu) return this.sortMenu(t);
    const collapsed = narrow();
    const sort = sortOf();
    let list = agents();
    this.listed = new Map(list.map((a) => [a.address, a.status]));
    const all = terminals();
    this.recs = this.records(all, cx);
    this.migratePins(all);
    const shown = focused()?.agent;
    const now = Date.now();
    this.track(list, now);
    // A kept sub-agent (one with a pane) is in agents() too: where a tree shows
    // it, it gets no row of its own, unless it's pinned.
    const nested = new Set(collapsed ? [] : list.flatMap((a) => this.tree(all, a.address).map((s) => s.t.address)));
    list = list.filter((a) => a.pinned || !nested.has(a.address));
    const tabCounts = new Map();
    for (const a of list) tabCounts.set(a.tab, (tabCounts.get(a.tab) ?? 0) + 1);
    const byPriority = sort.id === "priority";
    // A helper's done is its own row's news: it doesn't pull a working parent out of Working.
    const kidRank = (k) => { const s = this.kid(k); return RANK[s === "done" ? "idle" : s] ?? 0; };
    const urgency = new Map(list.map((a) => [a.address, Math.max(this.rank(a), ...this.tree(all, a.address).map((s) => kidRank(s.t)))]));
    const rankOf = (a) => urgency.get(a.address);
    if (byPriority) list = [...list].sort((x, y) => rankOf(y) - rankOf(x) || this.since(y) - this.since(x) || y.seq - x.seq);
    const pinned = list.filter((a) => a.pinned);
    const rest = list.filter((a) => !a.pinned);
    list = [...pinned, ...rest];
    setAgentOrder(list.map((a) => a.address));

    const withKids = (a, i) => {
      const subs = collapsed ? [] : this.tree(all, a.address);
      const r = row(a, i, subs);
      if (this.folded.has(a.address)) return [r];
      return [r, ...subs.map((s) => this.subRow(t, s, shown, byPriority))];
    };

    // The fold chevron; folded, the count too, colored by the most urgent one.
    const fold = (a, subs) => {
      const sts = subs.map((s) => this.kid(s.t));
      const top = sts.reduce((m, s) => ((RANK[s] ?? 0) > (RANK[m] ?? 0) ? s : m), null);
      const open = !this.folded.has(a.address);
      return div()
        .id(`fold-${a.address}`)
        .h(18)
        .px(3)
        .gap(3)
        .flex()
        .items_center()
        .rounded(4)
        .text_size(11)
        .text_color(open ? t.dim : (t[top] ?? t.dim))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          open ? this.folded.add(a.address) : this.folded.delete(a.address);
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none())
        .when(!open, (el) => el.child(String(subs.length)));
    };

    // A row reads "space \u00b7 detail": the detail is a tab someone named or the
    // agent's own title, never an automatic tab number unless two rows would
    // otherwise read the same.
    // Read the pane snapshot once: every host read copies the whole list into JS.
    const leads = leadPanes(panes());
    const tabs = new Map(spaces().flatMap(s => s.tabs).map(tab => [tab.id, tab]));
    const labels = new Map(list.map(a => {
      const tab = tabs.get(a.tab);
      const many = tabCounts.get(a.tab) > 1;
      return [a.address, tab ? title(many ? { ...tab, named: false } : tab, many ? a : leads.get(a.tab)) : (a.title || a.program?.name || "")];
    }));
    const label = (a) => labels.get(a.address);
    const detail = new Map(list.map(a => [a.address, /^\d+$/.test(label(a)) ? null : label(a)]));
    const seen = {};
    for (const a of list) { const k = `${a.space_name}\u0000${detail.get(a.address) ?? ""}`; seen[k] = (seen[k] ?? 0) + 1; }
    for (const a of list) {
      if (detail.get(a.address) == null && seen[`${a.space_name}\u0000`] > 1) detail.set(a.address, label(a));
    }

    const row = (a, i, subs = []) => {
      const pic = icon(a.program, 16, t.foreground);
      const more = detail.get(a.address);
      // An agent on another machine (`vps/t7`) says which.
      const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
      // Its own turn ended but something it started still works or needs the user: say that.
      const under = a.status === "idle" ? [this.own(a), ...subs.map((s) => this.kid(s.t))] : [];
      const busy = under.includes("blocked") ? "blocked" : under.includes("working") ? "working" : null;
      if (collapsed) {
        return h_flex()
          .id(`ag-${a.address}`)
          .h(26)
          .mx(6)
          .px(2)
          .rounded(6)
          .flex_none()
          .items_center()
          .gap(4)
          .when(a.focused, (el) => el.bg(t.selected))
          .hover((s) => s.bg(t.hover))
          .on_click(() => run("pane.focus", { pane: a.pane }))
          .child(div().flex_1().min_w(0).whitespace_nowrap().text_right().text_color(a.focused ? t.foreground : t.muted).child(String(i + 1)))
          .child(h_flex().w(14).flex_none().items_center().justify_center().child(this.status(t, busy ? { status: busy } : a, true)));
      }
      const when = this.since(a);
      const idle = a.status === "idle" && !a.focused && !busy;
      const isPinned = a.pinned;
      const pin = div()
        .id(`pin-${a.address}`)
        .flex_none()
        .p(2)
        .rounded(4)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(isPinned ? "Unpin" : "Pin to the top")
        .on_click((_e, cx) => {
          cx.stop_propagation();
          run("terminal.pin", { terminal: a.address, pinned: !isPinned });
          // The row moves away from under the pointer, and no hover-out comes.
          this.hovered = null;
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/${isPinned ? "pin-off" : "pin"}.svg`).size(13));
      // Under a space header the space goes without saying; an automatic tab number says nothing.
      // Without a space header above (priority, pinned) the row names its space.
      const full = byPriority || isPinned;
      const name = full ? a.space_name || label(a) : more ?? (/^\d+$/.test(label(a)) ? a.program?.name || label(a) : label(a));
      return h_flex()
        .id(`ag-${a.address}`)
        .px(8)
        .h(30)
        .flex_none()
        .rounded(8)
        .items_center()
        .gap(9)
        .when(a.focused, (el) => el.bg(t.selected))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_hover((on, cx) => {
          if (on) this.hovered = a.address;
          else if (this.hovered === a.address) this.hovered = null;
          cx.notify();
        })
        .on_click(() => run("pane.focus", { pane: a.pane }))
        .when(Boolean(pic), el => el.child(div().id(`agent-fold-${a.address}`)
          .when(subs.length > 0, el => el.on_click((_e, cx) => {
            cx.stop_propagation();
            this.folded.has(a.address) ? this.folded.delete(a.address) : this.folded.add(a.address);
            cx.notify();
          })).child(pic)))
        .child(h_flex().flex_1().min_w(0).gap(5).items_center()
          .child(div().min_w(0).max_w(full && more ? 120 : 200).truncate().text_color(idle ? t.muted : t.foreground).child(name))
          .when(full && Boolean(more), el => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`\u00b7 ${more}`))))
        .when(Boolean(machine), el => el.child(div().text_size(10).text_color(t.dim).child(machine)))
        .when(subs.length > 0, el => el.child(fold(a, subs)))
        .when(this.hovered === a.address, el => el.child(pin))
        .when(this.hovered !== a.address && Boolean(when), el => el.child(div().flex_none().text_size(11).text_color(t.dim).child(duration(now - when))))
        .child(this.status(t, busy ? { status: busy } : a, byPriority && !isPinned));
    };

    // Groups in list order: spaces (grouped) or priority sections. Agents of a
    // space are next to each other in agents(), so neighbours make a group.
    const groups = pinned.length ? [{ id: "pinned", label: "Pinned", status: null, members: pinned }] : [];
    for (const a of rest) {
      const r = rankOf(a) || RANK.idle;
      const id = byPriority ? `sec-${r}` : `sp-${a.space}`;
      if (groups.at(-1)?.id === id) groups.at(-1).members.push(a);
      else groups.push({ id, label: byPriority ? SECTION[r] : a.space_name || "", status: byPriority ? SECTION_STATUS[r] : null, members: [a] });
    }

    // A group's header; it folds the group. Folded, it says how many and the most urgent state.
    const header = (g) => {
      const open = !this.folded.has(g.id);
      const top = g.members.reduce((m, a) => ((RANK[a.status] ?? 0) > (RANK[m] ?? 0) ? a.status : m), null);
      return h_flex()
        .id(g.id)
        .px(8)
        .pt(8)
        .h(30)
        .flex_none()
        .gap(6)
        .items_center()
        .text_size(11)
        .font_medium()
        .cursor_pointer()
        .hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => {
          open ? this.folded.add(g.id) : this.folded.delete(g.id);
          cx.notify();
        })
        .child(div().truncate().text_color(t[g.status] ?? t.dim).child(g.label))
        .when(byPriority || !open, (el) => el.child(div().text_color(t.dim).child(String(g.members.length))))
        .child(div().flex_1())
        .when(!open, (el) => el
          .when(!byPriority && top && top !== "idle", (el) => el.child(this.status(t, { status: top }, true)))
          .child(svg("mods/workspace-chrome/chevron-right.svg").size(11).flex_none().text_color(t.dim)));
    };
    const rows = collapsed
      ? list.flatMap(withKids)
      : groups.flatMap((g) => [header(g), ...(this.folded.has(g.id) ? [] : g.members.flatMap(withKids))]);

    return v_flex()
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(13)
      .when(!collapsed, (el) =>
        el.child(
          h_flex()
            .px(16)
            .h(41)
            .pt(14)
            .pb(5)
            .flex_none()
            .items_center()
            .justify_between()
            .child(div().text_size(11.5).font_medium().text_color(t.dim).child("Agents"))
            .child(
              div()
                .id("ag-sort")
                .text_size(11)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(() => openOverlay({ mod: "agents", kind: "popup", width: 200, height: 140, props: { sortMenu: true } }))
                .tooltip(`Sort agents: ${sort.label}`)
                .child(svg(`mods/workspace-chrome/${sort.icon}.svg`).size(14)),
            ),
        ),
      )
      .when(list.length === 0 && !collapsed, (el) =>
        el.child(div().px(12).text_size(12).text_color(t.dim).child("No agent status yet. Agents show up here when they report their status. Older versions and agents inside tmux may not.")),
      )
      .child(v_flex().id("ag-list").flex_1().min_h(0).px(collapsed ? 0 : 8).overflow_y_scrollbar().mode("always").children(rows))
      .when(collapsed, (el) =>
        el.child(
          h_flex()
            .h(28)
            .items_center()
            .justify_center()
            .child(
              div()
                .id("collapse")
                .text_size(13)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(toggleSidebar)
                .child("»"),
            ),
        ),
      );
  }
}
