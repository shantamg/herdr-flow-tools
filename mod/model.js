// What Flow draws, worked out from Herdr's live data: containers (machines,
// spaces, repos and worktrees), the terminals in them, and the edges between
// terminals. Nothing here is invented: a field that isn't in the data is left
// out, and an edge is only drawn when both of its ends are live.

export const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}#(\[]+/u, "").trim();
export const machineOf = (address) => (address.includes("/") ? address.split("/")[0] : null);
const base = (p) => (p ?? "").replace(/\/+$/, "").split("/").pop() || "/";

// What a machine is called on screen: this computer has no name of its own.
export const machineName = (m) => m ?? "This Mac";

// What probe.sh printed: each folder's git facts and the instruction files
// found for it, and the files of each user-level config folder ("U:<dir>").
export function parseProbe(stdout) {
  const dirs = {}, user = {}, task = {}, touched = {}, account = {}, msgs = {}, telegram = [];
  for (const line of stdout.split("\n")) {
    const c = line.split("\t");
    if (c[0] === "D") dirs[c[1]] = { top: c[2] || null, common: c[3] || null, branch: c[4] || null, files: [], changes: [], changed: 0 };
    else if (c[0] === "N" && dirs[c[1]]) dirs[c[1]].changed = Number(c[2]) || 0;
    else if (c[0] === "G" && dirs[c[1]]) dirs[c[1]].changes.push({ code: c[2].slice(0, 2), path: c[2].slice(3).replace(/^.* -> /, "").replace(/^"(.*)"$/, "$1") });
    else if (c[0] === "S") (touched[c[1]] = []), (msgs[c[1]] = []);
    else if (c[0] === "A") account[c[1]] = { dir: c[2], at: (Number(c[3]) || 0) * 1000 };
    else if (c[0] === "M") (msgs[c[1]] ??= []).push({ way: c[2], peer: c[3], at: Date.parse(c[4]) || 0 });
    else if (c[0] === "K") telegram.push({ target: c[1], name: c[2], chat: c[3], thread: c[4], made: (Number(c[5]) || 0) * 1000 });
    else if (c[0] === "T") (touched[c[1]] ??= []).push({ tool: c[2], count: Number(c[3]) || 0, path: c[4], real: c[5] || c[4] });
    else if (c[0] === "F" && c[1].startsWith("U:")) (user[c[1].slice(2)] ??= []).push({ scope: "user", path: c[3], real: c[4] || c[3] });
    else if (c[0] === "F" && c[1].startsWith("X:")) task[c[1].slice(2)] = { scope: "task", path: c[3], real: c[4] || c[3] };
    else if (c[0] === "F" && dirs[c[1]]) dirs[c[1]].files.push({ scope: c[2], path: c[3], real: c[4] || c[3] });
  }
  return { dirs, user, task, touched, account, msgs, telegram };
}

// The text an agent was started with: the long arguments of its command.
export const taskOf = (t) => (t.argv ?? []).filter((x) => typeof x === "string" && x.length > 40).join("\n");

// Files named in that text: a path with a folder in it, or a NAME.md.
export function taskPaths(t) {
  const out = [];
  for (const m of taskOf(t).matchAll(/(?<![\w:/.@-])((?:~\/|\.{1,2}\/|\/)?[\w.@-]+(?:\/[\w.@-]+)*\.(?:md|txt|json|ya?ml|toml|sh|py|ts|js))(?![\w/-])/g)) {
    const p = m[1];
    if (!p.includes("/") && !/^[A-Z][A-Z_-]+\.md$/.test(p)) continue;
    if (!out.includes(p)) out.push(p);
    if (out.length >= 6) break;
  }
  return out;
}

// A Claude Code session's id, when the terminal's labels give one that is
// safe to look a transcript up by.
export function claudeSession(t) {
  const id = t.labels?.["agent.session"];
  return /claude/.test(t.labels?.["agent.kind"] ?? "") && /^[0-9a-f-]{20,40}$/.test(id ?? "") ? id : null;
}

// An agent's kind and session id, when its labels give one that is safe to
// look a transcript up by.
export function sessionOf(t) {
  const kind = /claude/.test(t.labels?.["agent.kind"] ?? "") ? "claude" : /codex/.test(t.labels?.["agent.kind"] ?? "") ? "codex" : null;
  const id = t.labels?.["agent.session"];
  return kind && /^[0-9a-f-]{20,40}$/.test(id ?? "") ? { kind, id } : null;
}

// The user-level folder an agent reads its own instructions from (where its
// transcript was found, once known), and the one file name it reads there.
export function userConfig(t, account) {
  const kind = t.labels?.["agent.kind"] ?? t.program?.key ?? "";
  if (/claude/.test(kind)) return { dir: account?.dir ?? t.labels?.["agent.config_dir"] ?? "~/.claude", name: "CLAUDE.md" };
  if (/codex/.test(kind)) return { dir: account?.dir ?? "~/.codex", name: "AGENTS.md" };
  return null;
}

// The account a config folder belongs to. An ai-accounts profile goes by its
// name. Otherwise the limits dashboard's own config for that machine says
// (its sources: provider, account, home); on this computer the default
// folders are Personal. A default folder nothing names is "<machine> default"
// rather than a guess.
export function accountName(dir, machine, kind, table) {
  if (!dir) return null;
  const m = /\/ai-accounts\/accounts\/([^/]+)\//.exec(`${dir}/`);
  if (m) return m[1].length <= 3 ? m[1].toUpperCase() : m[1][0].toUpperCase() + m[1].slice(1);
  const at = dir.replace(/^\/(Users|home)\/[^/]+/, "~").replace(/\/+$/, "");
  const src = (table?.[machine ?? "mac"]?.sources ?? []).find((x) => x.provider === kind && (x.home ?? "").replace(/\/+$/, "") === at);
  if (src?.account) return src.account;
  if (!/^~\/\.(claude|codex)$/.test(at)) return null;
  return machine ? `${machine} default` : "Personal";
}

const homeOf = (p) => (p ?? "").replace(/^\/(Users|home)\/[^/]+/, "~");

// An address written on a machine (in a task, a transcript, a label), as the
// live terminal it means. A bare address is that machine's own terminal and
// never another machine's; only "machine/t7" (or "mac/t7", this computer)
// crosses machines. Null when no such terminal is live.
function resolve(ref, fromMachine, byAddress) {
  if (!ref) return null;
  const id = ref.startsWith("mac/") ? ref.slice(4) : ref.includes("/") ? ref : fromMachine ? `${fromMachine}/${ref}` : ref;
  return byAddress.has(id) ? id : null;
}

const STATUSES = ["blocked", "working", "done", "idle"];

export function buildModel(live, extra, grouping) {
  const { terminals, spaces, agents, panes, machines } = live;
  const tabSpace = new Map();
  const tabName = new Map();
  const spaceById = new Map();
  for (const s of spaces) {
    spaceById.set(s.id, s);
    for (const t of s.tabs) (tabSpace.set(t.id, s.id), tabName.set(t.id, t.name));
  }
  const agentBy = new Map(agents.map((a) => [a.address, a]));
  const paneBy = new Map(panes.filter((p) => p.terminal).map((p) => [p.terminal, p]));
  const liveTerms = terminals.filter((t) => t.state === "live" || t.state == null);
  const byAddress = new Map(liveTerms.map((t) => [t.address, t]));

  // Who a terminal's children report to now: itself while it lives and has
  // named no successor; else its successor; else, once ended, its own parent.
  const facts = (addr) => (byAddress.has(addr) ? { live: true, successor: byAddress.get(addr).labels?.successor, parent: byAddress.get(addr).parent } : extra.gone?.[addr] ?? null);
  // Addresses are as hc gives them here: bare on this computer, machine/t elsewhere.
  const near = (ref) => (!ref ? null : ref.startsWith("mac/") ? ref.slice(4) : ref);
  const inherit = (addr, child) => {
    const seen = new Set([child]);
    for (let i = 0; addr && i < 8 && !seen.has(addr); i++) {
      seen.add(addr);
      const f = facts(addr);
      if (!f) return null; // ended and not yet read, or removed: unknown
      const next = near(f.successor);
      if (next) addr = next;
      else if (f.live) return addr;
      else addr = f.parent ?? null;
    }
    return null;
  };

  const nodes = new Map();
  for (const t of liveTerms) {
    const machine = machineOf(t.address);
    const a = agentBy.get(t.address);
    const p = paneBy.get(t.address);
    const L = t.labels ?? {};
    const pre = (id) => (id && machine && !id.includes("/") ? `${machine}/${id}` : id);
    const cwd = t.foreground?.cwd ?? p?.cwd ?? t.cwd ?? null;
    const git = extra.git[`${machine ?? ""}|${cwd}`] ?? null;
    const mk = machine ?? "";
    const to = resolve(L["reports-to"], machine, byAddress);
    const handed = to && to !== t.address ? to : null;
    const heir = handed ? null : inherit(t.parent, t.address);
    const ses = sessionOf(t);
    const acct = ses ? extra.account[`${mk}|${ses.id}`] ?? null : null;
    const uc = userConfig(t, acct);
    const argv = t.argv ?? [];
    const mi = argv.indexOf("--model");
    const task = taskOf(t);
    const info = extra.recap[t.address] ?? null;
    const telegram = Object.entries(L).filter(([k, v]) => /telegram/i.test(k) || /t\.me\//.test(String(v)));
    nodes.set(t.address, {
      id: t.address,
      machine,
      short: t.address.split("/").pop(),
      name: L["flow.name"] || t.name || a?.pane_name || a?.tab_name || p?.name || L["agent.tab_name"] || t.program?.name || t.address,
      title: clean(t.title ?? a?.title),
      kind: t.report?.app ?? a?.app ?? t.agent ?? t.program?.key ?? "program",
      program: t.program ?? a?.program ?? null,
      isAgent: Boolean(a || t.report || t.program?.agent),
      status: STATUSES.includes(t.status) ? t.status : a?.status ?? null,
      note: t.report?.msg ?? null,
      turn: t.turn ?? null,
      cwd,
      branch: p?.branch ?? git?.branch ?? info?.branch ?? null,
      git,
      space: a?.space ?? (p ? tabSpace.get(p.tab) : null) ?? pre(L["herdr.space"] ?? L["agent.space_id"]) ?? null,
      tab: a?.tab_name ?? (p ? tabName.get(p.tab) : null) ?? L["agent.tab_name"] ?? null,
      hasPane: Boolean(p),
      // Who it reports to: the core's parent, which is set when it starts and
      // never changes, unless a reports-to label names a live terminal (a
      // handoff to another hub: `hc label t31 reports-to=t33`).
      // Then, by rule: a parent that named a successor (retiring, or ended)
      // passes its children to it; one that ended without naming one passes
      // them to its own parent. Nothing is set by hand on the children.
      handed: Boolean(handed),
      heirVia: heir && heir !== t.parent ? (byAddress.has(t.parent) || extra.gone?.[t.parent]?.successor ? "successor" : "inherited") : null,
      parent: handed ?? heir,
      parentGone: !handed && !heir && t.parent ? t.parent : null,
      bornTo: (handed ?? heir) && t.parent && t.parent !== (handed ?? heir) ? t.parent : null,
      parentEnded: t.parent && !byAddress.has(t.parent) ? t.parent : null,
      spawnedRef: L["spawned-by"] && L["spawned-by"] !== "cli" ? L["spawned-by"] : null,
      spawnedMs: Number(L["spawned-by-created-ms"]) || null,
      spawned: null,
      model: mi >= 0 ? argv[mi + 1] : info?.model ?? null,
      task,
      brief: /(\S*BRIEF\.md)/.exec(task)?.[1] ?? null,
      info,
      telegram,
      gitFiles: git?.files ?? [],
      userFiles: uc ? (extra.user[`${mk}|${uc.dir}`] ?? []).filter((f) => base(f.path) === uc.name) : [],
      taskFiles: taskPaths(t).map((p) => extra.task[`${mk}|${cwd}|${p}`]).filter(Boolean),
      touched: extra.touched[`${mk}|${ses?.id}`] ?? [],
      msgs: extra.msgs[`${mk}|${ses?.id}`] ?? [],
      ...busy(extra.procs?.[`${mk}|${t.address.split("/").pop()}`] ?? [], machine),
      gate: gateOf(extra.gate?.[mk], t.address.split("/").pop()),
      account: accountName(acct?.dir ?? (ses ? L["agent.config_dir"] : null), machine, ses?.kind, extra.accounts),
      activeAt: acct?.at || Date.parse(info?.active ?? "") || null,
      topic: null,
      lost: new Map(),
      overlaps: [],
      files: [],
      sharedFiles: [],
      work: { changed: [], read: [] },
      created: t.created_ms ?? 0,
      children: [],
    });
    // Herdr says "working" while its command sits in the gate's queue: it is
    // waiting for a slot, and says so.
    const made = nodes.get(t.address);
    if (made.status === "working" && made.gate?.waits.length) made.status = "waiting";
  }

  // A terminal nothing places (a helper its agent started, with no pane or
  // labels) belongs where its parent is.
  for (const n of nodes.values()) {
    let up = n;
    for (let i = 0; i < 8 && !n.space && up?.parent; i++) {
      up = nodes.get(up.parent);
      if (up?.space && up.machine === n.machine) n.space = up.space;
    }
  }

  // Edges. "reports": the core's own parent link (the child reports back with
  // hc send). "spawned": a spawned-by label whose starter is still live but
  // isn't the core's parent. "info": a live terminal named in the task this one
  // was started with, or a Telegram link in its labels.
  // Messages: what one terminal sent another with hc send, as the sender's
  // transcript shows it sending and the receiver's shows it arriving (the
  // larger of the two counts, since only one side may have a transcript).
  // A message counts toward a terminal only if it was sent after that
  // terminal was made: before that, the address was someone else's. Those,
  // and ones to an address with no live terminal, are kept as a note for the
  // inspector and draw no line.
  const sent = new Map();
  for (const n of nodes.values()) {
    for (const m of n.msgs) {
      const peer = resolve(m.peer, n.machine, byAddress);
      if (!peer || !m.at || m.at < (nodes.get(peer).created || 0) - 1000) {
        const k = `${m.way === "in" ? "from" : "to"} ${m.peer}`;
        n.lost.set(k, (n.lost.get(k) ?? 0) + 1);
        continue;
      }
      if (peer === n.id) continue;
      const [from, to] = m.way === "in" ? [peer, n.id] : [n.id, peer];
      const e = sent.get(`${from}>${to}`) ?? sent.set(`${from}>${to}`, { from, to, in: [], out: [], last: 0 }).get(`${from}>${to}`);
      e[m.way].push(m.at);
      e.last = Math.max(e.last, m.at);
    }
  }

  // Who reports to whom now, from the trail the messages leave. The core's
  // parent only says who started a terminal; a handoff to another hub shows
  // in who it then writes to. Between two that write to each other, the upper
  // one is whichever started the other, else whichever wrote first. A
  // terminal whose starter no longer holds it reports to the upper one it last wrote to (one stray message to
  // another doesn't move it: it takes two). With no such trail, the rules
  // above stand: the starter, its successor, or the starter's own parent.
  const times = (from, to) => { const m = sent.get(`${from}>${to}`); return m ? (m.out.length >= m.in.length ? m.out : m.in).slice().sort((x, y) => x - y) : []; };
  const started = (child, by) => { const c = nodes.get(child); return c.core === by || resolve(c.spawnedRef, c.machine, byAddress) === by; };
  for (const n of nodes.values()) {
    const own = byAddress.get(n.id).parent; n.core = own && byAddress.has(own) ? own : null;
    n.rule = n.parent; // what the rules alone say
    n.via = n.handed ? "label" : !n.parent ? null : n.parent === n.core ? "start" : n.heirVia;
  }
  for (const n of nodes.values()) {
    if (n.handed) continue;
    // A starter that still runs (and has named no successor) keeps its line:
    // helping another hub for a while doesn't move it. The trail decides
    // only once the starter has ended, or handed over, or there was none.
    const kept = n.parent && n.parent === n.core;
    const ups = [];
    for (const m of sent.values()) {
      if (m.from !== n.id) continue;
      const P = m.to, out = times(n.id, P), back = times(P, n.id);
      if (!out.length) continue;
      const upper = started(n.id, P) ? true : started(P, n.id) ? false : back.length > 0 && back[0] < out[0];
      if (upper) ups.push({ to: P, n: out.length, last: out[out.length - 1], starter: started(n.id, P) });
    }
    ups.sort((x, y) => y.last - x.last);
    const pick = ups.find((u) => u.n >= 2 || u.starter || ups.length === 1);
    if (pick && pick.to !== n.parent && !kept) (n.trail = pick.to);
    else if (pick) n.via = n.via === "start" ? "start" : "messages";
  }
  // Applied only where it makes no circle of reports.
  for (const n of nodes.values()) {
    if (!n.trail) continue;
    let up = n.trail, ok = true;
    for (let i = 0; up && i < 40; i++) {
      if (up === n.id) { ok = false; break; }
      const u = nodes.get(up);
      up = u.trail ?? u.parent;
    }
    if (!ok) { n.trail = null; continue; }
    n.bornTo = n.core ?? n.parentEnded ?? n.bornTo ?? null;
    n.parent = n.trail;
    n.parentGone = null;
    n.via = "messages";
  }

  const edges = [];
  const seen = new Set();
  const add = (from, to, kind) => {
    const k = `${from}>${to}`;
    if (from === to || seen.has(k)) return;
    seen.add(k);
    edges.push({ id: `${kind}:${k}`, from, to, kind });
  };
  for (const n of nodes.values()) if (n.parent) (add(n.id, n.parent, "reports"), nodes.get(n.parent).children.push(n.id));
  // Its starter, when it now reports to someone else and the starter still runs.
  for (const n of nodes.values()) if (n.core && n.parent && n.core !== n.parent) add(n.id, n.core, "spawned");
  // What a reports line can say of itself: why, and the messages behind it.
  for (const e of edges) {
    if (e.kind !== "reports") continue;
    const n = nodes.get(e.from), up = times(e.from, e.to), down = times(e.to, e.from);
    Object.assign(e, { via: n.via, bornTo: n.bornTo ?? null, ended: n.parentEnded ?? null, up, down });
  }
  for (const n of nodes.values()) {
    if (!n.spawnedRef) continue;
    // Addresses are reused, so the label alone says little. With the
    // starter's creation time on the label, it is whichever live terminal of
    // that address was made then, on any machine. Without it, only this
    // machine's own terminal of that address, and only if it is the older.
    let to = null;
    if (n.spawnedMs) {
      const short = n.spawnedRef.split("/").pop();
      to = [...nodes.values()].find((x) => x.short === short && Math.abs((x.created || 0) - n.spawnedMs) <= 5000)?.id ?? null;
    } else {
      to = resolve(n.spawnedRef, n.machine, byAddress);
      if (to && (nodes.get(to).created || 0) > (n.created || 0)) to = null;
    }
    n.spawned = to;
    if (to && to !== n.parent) (add(n.id, to, "spawned"), nodes.get(to).children.push(n.id));
  }
  for (const n of nodes.values()) {
    for (const m of n.task.matchAll(/(?:^|[^\w/.-])((?:[a-z][\w-]*\/)?t[0-9a-z]{1,3})(?![\w/-])/g)) {
      if (!/\d/.test(m[1].split("/").pop())) continue;
      const to = resolve(m[1], n.machine, byAddress);
      if (to && (nodes.get(to).created || 0) <= (n.created || 0) + 2000) add(n.id, to, "info");
    }
  }

  for (const m of sent.values()) edges.push({ id: `sent:${m.from}>${m.to}`, kind: "sent", from: m.from, to: m.to, count: Math.max(m.in.length, m.out.length), last: m.last, ins: m.in, outs: m.out });

  // Telegram topics, from Telegram Control's own links: a link names a
  // terminal by address as that machine knows it ("mac/..." is this
  // computer), and counts only if it was made after the terminal was.
  for (const [machine, rows] of Object.entries(extra.telegram)) {
    for (const r of rows) {
      const id = r.target.startsWith("mac/") ? r.target.slice(4) : r.target.includes("/") ? r.target : machine ? `${machine}/${r.target}` : r.target;
      const n = nodes.get(id);
      if (!n) continue;
      // A link older than the terminal itself may be a past holder of the
      // address: shown, but marked as unsure, and a sure one wins over it.
      const stale = r.made < n.created - 60000;
      if (n.topic && (n.topic.stale < stale || (n.topic.stale === stale && n.topic.made > r.made))) continue;
      n.topic = { name: r.name, made: r.made, stale, from: machine || null, url: `https://t.me/c/${String(r.chat).replace(/^-100/, "")}/${r.thread}` };
    }
  }

  // Containers. A repo (or a worktree of one, or a plain folder) holds the
  // terminals working in it; a space holds its repos; a machine its spaces.
  // Grouped by project instead, a space's name comes first, over machines.
  const containers = new Map();
  const box = (id, kind, label, parent, more = {}) => {
    if (!containers.has(id)) {
      const c = { id, kind, label, parent, kids: [], nodes: [], files: [], shared: [], byReal: new Map(), ...more };
      containers.set(id, c);
      if (parent) containers.get(parent).kids.push(id);
    }
    return containers.get(id);
  };
  const roots = [];
  const root = (id, kind, label, more) => {
    if (!containers.has(id)) roots.push(id);
    return box(id, kind, label, null, more);
  };
  const byProject = grouping === "project";
  if (!byProject) for (const m of machines) root(`m:${m.name ?? ""}`, "machine", machineName(m.name), { machine: m.name, state: m.layout });

  const sorted = [...nodes.values()].sort((a, b) => (a.created || 0) - (b.created || 0));
  for (const n of sorted) {
    const sp = spaceById.get(n.space);
    const spaceLabel = sp?.name ?? byAddress.get(n.id)?.labels?.["agent.space_name"] ?? "No space";
    let holder;
    if (byProject) {
      const pr = root(`p:${spaceLabel}`, "space", spaceLabel, { project: spaceLabel });
      holder = box(`${pr.id}|m:${n.machine ?? ""}`, "machine", machineName(n.machine), pr.id, { machine: n.machine });
    } else {
      const m = root(`m:${n.machine ?? ""}`, "machine", machineName(n.machine), { machine: n.machine });
      holder = box(`${m.id}|s:${n.space ?? spaceLabel}`, "space", spaceLabel, m.id, { project: spaceLabel, space: sp?.id ?? null });
    }
    const g = n.git;
    const top = g?.top ?? n.cwd ?? "?";
    const main = g?.common ? g.common.replace(/\/\.git(\/.*)?$/, "") : null;
    const worktree = Boolean(main && g.top && main !== g.top);
    const label = !g?.top ? (n.cwd && /^(\/Users\/[^/]+|\/home\/[^/]+|\/root)$/.test(n.cwd) ? "~" : base(n.cwd)) : worktree ? base(main) : base(g.top);
    const repo = box(`${holder.id}|r:${top}`, g?.top ? (worktree ? "worktree" : "repo") : "folder", worktree ? base(g.top) : label, holder.id,
      { path: top, branch: g?.branch ?? null, worktree: worktree ? label : null, machine: n.machine, project: spaceLabel });
    repo.nodes.push(n.id);
    repo.uncommitted = g?.changed ?? 0;
    n.container = repo.id;
    n.machineBox = byProject ? holder.id : `m:${n.machine ?? ""}`;
    n.project = spaceLabel;
  }

  // Files. One item per real file (a link and what it points to are one file,
  // shown once under both names). What every agent in a container reads is
  // that container's: the user-level file on the machine, a repo's own
  // instruction files on the repo. An agent keeps only what is its alone: a
  // file named in its task and a nested instruction file only it is under.
  // What it changed and read is kept apart (its "work"), as counts first.
  const put = (c, list, f, scope, n, more = {}) => {
    let item = c.byReal.get(f.real);
    if (!item) {
      item = { key: f.real, real: f.real, scope, machine: n.machine, paths: [], users: [], top: containers.get(n.container).path, shared: list === c.shared, ...more };
      c.byReal.set(f.real, item);
      list.push(item);
    }
    if (!item.paths.includes(f.path)) item.paths.push(f.path);
    if (!item.users.includes(n.id)) item.users.push(n.id);
    return item;
  };
  const under = new Map(); // repo|real -> the agents below a nested file
  for (const n of sorted) {
    const repo = containers.get(n.container), mbox = containers.get(n.machineBox);
    for (const f of n.userFiles) put(mbox, mbox.shared, f, "user", n);
    for (const f of n.gitFiles) {
      if (f.scope === "repo") put(repo, repo.shared, f, "repo", n);
      else (under.get(`${repo.id}|${f.real}`) ?? under.set(`${repo.id}|${f.real}`, new Set()).get(`${repo.id}|${f.real}`)).add(n.id);
    }
  }
  const INSTRUCTIONS = /^(CLAUDE|AGENTS)\.md$/;
  for (const n of sorted) {
    const repo = containers.get(n.container), mbox = containers.get(n.machineBox);
    const own = (f, scope, more) => {
      const had = repo.byReal.get(f.real);
      // A repo's BRIEF.md that a task names is that agent's brief.
      if (had?.shared && !INSTRUCTIONS.test(base(f.real)) && scope === "task") {
        repo.shared.splice(repo.shared.indexOf(had), 1);
        repo.byReal.delete(f.real);
      } else if (had?.shared || mbox.byReal.has(f.real)) return;
      put(repo, repo.files, f, scope, n, more);
      if (!n.files.includes(f.real)) n.files.push(f.real);
    };
    for (const f of n.gitFiles) {
      if (f.scope !== "nested") continue;
      if (under.get(`${repo.id}|${f.real}`).size === 1) own(f, "nested");
      else put(repo, repo.shared, f, "nested", n);
    }
    for (const f of n.taskFiles) own(f, "task");
    // Its work: what its own transcript says it edited, wrote and read, and,
    // when it has a checkout to itself, what isn't committed there.
    const TMP = /^\/(private\/)?tmp\/|\/scratchpad\//;
    const seen = new Map();
    for (const f of n.touched) {
      if (TMP.test(f.real)) continue;
      const e = seen.get(f.real) ?? seen.set(f.real, { real: f.real, path: f.path, read: 0, edit: 0, write: 0, git: false }).get(f.real);
      if (f.tool === "Read") e.read += f.count;
      else if (f.tool === "Write") e.write += f.count;
      else e.edit += f.count;
    }
    const top = n.git?.top;
    if (top && repo.nodes.length === 1) {
      for (const g of n.git.changes ?? []) {
        if (g.code.includes("D") || g.path.endsWith("/")) continue;
        const abs = `${top}/${g.path}`;
        const e = seen.get(abs) ?? seen.set(abs, { real: abs, path: abs, read: 0, edit: 0, write: 0 }).get(abs);
        e.git = true;
        e.untracked = g.code.includes("?") || g.code[0] === "A";
      }
    }
    const item = (e, kind) => ({ key: e.real, real: e.real, paths: [e.path], machine: n.machine, scope: kind, kind, count: kind === "read" ? e.read : e.edit + e.write, git: e.git,
      name: base(e.real), also: [], label: base(e.real), where: top && e.real.startsWith(`${top}/`) ? e.real.slice(top.length + 1) : homeOf(e.real), users: [n.id], shared: false, anchor: n.id });
    for (const e of seen.values()) {
      const changed = e.edit || e.write || e.git;
      if (changed) n.work.changed.push(item(e, e.untracked || (e.write && !e.edit && !e.read && !e.git) ? "new" : "edited"));
      else if (e.read && !INSTRUCTIONS.test(base(e.real)) && !repo.byReal.has(e.real) && !mbox.byReal.has(e.real)) n.work.read.push(item(e, "read"));
    }
    n.work.changed.sort((a, b) => b.count - a.count);
    n.work.read.sort((a, b) => b.count - a.count);
    n.sharedFiles = [...repo.shared, ...mbox.shared];
    if (n.topic) {
      const key = `telegram:${n.id}`;
      repo.files.push({ key, real: key, scope: "telegram", machine: n.machine, paths: [], users: [n.id], shared: false, topic: n.topic, fixed: n.topic.stale ? `${n.topic.name} ?` : n.topic.name });
      n.topicChip = key;
    }
  }

  // Overlaps: two live agents that changed the same file, or that are at
  // work in the same checkout (one folder, one branch) at the same time.
  const clash = (a, b, why) => {
    const [x, y] = a < b ? [a, b] : [b, a];
    let e = edges.find((z) => z.kind === "overlap" && z.from === x && z.to === y);
    if (!e) edges.push((e = { id: `overlap:${x}>${y}`, kind: "overlap", from: x, to: y, why: [] }));
    if (!e.why.includes(why)) e.why.push(why);
    for (const [me, other] of [[x, y], [y, x]]) {
      const n = nodes.get(me);
      const text = `${why}, with ${nodes.get(other).name} (${other})`;
      if (!n.overlaps.includes(text)) n.overlaps.push(text);
    }
  };
  const editors = new Map();
  for (const n of sorted) {
    for (const f of n.work.changed) {
      if (!f.count) continue; // seen only in git: not known to be this agent's
      const k = `${n.machine ?? ""}|${f.real}`;
      for (const other of editors.get(k) ?? []) clash(other, n.id, `both edited ${f.where}`);
      (editors.get(k) ?? editors.set(k, []).get(k)).push(n.id);
    }
  }
  for (const c of containers.values()) {
    if (c.kind === "folder" || c.nodes.length < 2) continue;
    const agents = c.nodes.map((id) => nodes.get(id)).filter((n) => n.isAgent);
    c.sharing = agents.length > 1 ? agents.length : 0;
    const busy = agents.filter((n) => n.status === "working" || n.work.changed.some((f) => f.count && f.real.startsWith(`${c.path}/`)));
    for (let i = 0; i < busy.length; i++) for (let j = i + 1; j < busy.length; j++) {
      clash(busy[i].id, busy[j].id, `same checkout (${c.label}${c.branch ? ` ⑂ ${c.branch}` : ""})`);
    }
  }

  // A file's name on its chip: the real file first, then the other names it
  // goes by. Inside the repo, from its top; elsewhere, from home.
  const TAG = { nested: "nested", user: "user", task: "task" };
  for (const c of containers.values()) {
    for (const f of [...c.shared, ...c.files]) {
      if (f.fixed) {
        (f.name = f.label = f.fixed), (f.also = []), (f.tag = "telegram");
        continue;
      }
      f.paths.sort((a, b) => (a === f.real ? -1 : b === f.real ? 1 : 0));
      // Its own files go by their name alone; the folder is in the inspector.
      const show = (p) => (f.scope === "task" ? base(p) : f.top && p.startsWith(`${f.top}/`) ? p.slice(f.top.length + 1) : homeOf(p));
      const names = [...new Set((f.paths.includes(f.real) ? f.paths : [f.real, ...f.paths]).map(show))];
      f.name = names[0];
      f.also = names.slice(1);
      f.label = f.also.length ? `${f.name} (= ${f.also.join(", ")})` : f.name;
      f.tag = TAG[f.scope] ?? null;
    }
    // Two different files with one name: each with its folder.
    const all = [...c.shared, ...c.files].filter((f) => !f.fixed);
    for (const f of all) {
      if (all.some((g) => g !== f && g.name === f.name)) {
        f.name = f.real.split("/").slice(-2).join("/");
        f.label = f.also.length ? `${f.name} (= ${f.also.join(", ")})` : f.name;
      }
    }
  }
  for (const n of nodes.values()) {
    const all = [...n.work.changed, ...n.work.read];
    const twice = new Set(all.map((f) => f.name).filter((x, i, a) => a.indexOf(x) !== i));
    for (const f of all) if (twice.has(f.name)) f.name = f.label = f.real.split("/").slice(-2).join("/");
  }

  // Within a repo, a starter comes before what it started.
  for (const c of containers.values()) {
    if (!c.nodes.length) continue;
    const inside = new Set(c.nodes);
    const out = [];
    const visit = (id) => {
      if (out.includes(id)) return;
      out.push(id);
      for (const k of nodes.get(id).children) if (inside.has(k)) visit(k);
    };
    for (const id of c.nodes) {
      const n = nodes.get(id);
      const up = n.parent ?? n.spawned;
      if (!up || !inside.has(up)) visit(id);
    }
    for (const id of c.nodes) visit(id);
    c.nodes = out;
  }

  // What's in each container, by status, for its header and its folded form.
  const count = (c) => {
    if (c.counts) return c.counts;
    const k = { total: 0, working: 0, waiting: 0, blocked: 0, done: 0, idle: 0, other: 0 };
    for (const id of c.nodes) (k.total++, k[nodes.get(id).status ?? "other"]++);
    for (const kid of c.kids) for (const [s, v] of Object.entries(count(containers.get(kid)))) k[s] += v;
    return (c.counts = k);
  };
  for (const c of containers.values()) count(c);

  return { nodes, edges, containers, roots };
}

// What a redraw depends on: the parts of the live data the diagram shows.
export function signature(live) {
  return JSON.stringify([
    live.terminals.map((t) => [t.address, t.state, t.status, t.parent, t.labels?.["reports-to"], t.labels?.["flow.name"], t.labels?.successor, t.name, clean(t.title), t.turn, t.foreground?.cwd ?? t.cwd, t.report?.msg]),
    live.spaces.map((s) => [s.id, s.name, s.tabs.map((t) => [t.id, t.name])]),
    live.machines.map((m) => [m.name, m.layout]),
    live.panes.map((p) => [p.terminal, p.branch]),
  ]);
}

// Its place at the host's resource gate (`gate status --json`): the slots it
// holds and the ones it waits for, each with its command and since when. A
// session's helpers each hold or wait on their own. Null when it has none.
export function gateOf(host, tid) {
  const mine = (host?.leases ?? []).filter((l) => l.terminal === tid);
  if (!mine.length) return null;
  const one = (l) => ({ pool: l.pool.replace(/^wait:/, ""), slot: l.slot, cmd: l.command ?? "", name: l.name ?? "", since: (Number(l.started) || 0) * 1000 });
  const holds = mine.filter((l) => !l.pool.startsWith("wait:")).map(one).sort((a, b) => a.since - b.since);
  const waits = mine.filter((l) => l.pool.startsWith("wait:")).map(one).sort((a, b) => a.since - b.since);
  return { holds, waits };
}

// What a terminal's own processes say it is up to, beyond its status.
// `waits`: it is running `hc wait` on another terminal, or on its helpers.
// `running`: commands it started that are still going (the agent program
// itself, and whatever launched it, are not counted). Each has when it began.
export function busy(procs, machine) {
  const base0 = (c) => (c.split(" ")[0] ?? "").split("/").pop();
  const isAgent = (p) => /^(claude|codex)/.test(base0(p.cmd));
  const by = new Map(procs.map((p) => [p.pid, p]));
  const skip = new Set();
  for (const p of procs) if (isAgent(p)) for (let q = p; q && !skip.has(q.pid); q = by.get(q.ppid)) skip.add(q.pid);
  const waits = [], seen = new Set();
  const waiting = new Set();
  for (const p of procs) {
    const m = /(?:^|[\s\/'";&|(])hc wait((?:\s+[^\s'";&|)<>]+)*)/.exec(p.cmd);
    if (!m || skip.has(p.pid)) continue;
    waiting.add(p.pid);
    const args = m[1].trim().split(/\s+/).filter(Boolean);
    const target = args.find((a, i) => !a.startsWith("-") && !(i > 0 && /^--(output|timeout)$/.test(args[i - 1])));
    const on = args.includes("--children") ? null : !target ? null : target.startsWith("mac/") ? target.slice(4) : target.includes("/") || !machine ? target : `${machine}/${target}`;
    if (!args.includes("--children") && !on) continue;
    const k = on ?? "*";
    if (seen.has(k)) continue;
    seen.add(k);
    waits.push({ on, since: p.since });
  }
  // Only when the agent's own process was found: otherwise everything there
  // would look like something it had started.
  const running = [];
  if (skip.size) {
    const rest = procs.filter((p) => !skip.has(p.pid) && !waiting.has(p.pid));
    const ids = new Set(rest.map((p) => p.pid));
    for (const p of rest) {
      if (ids.has(p.ppid) || waiting.has(p.ppid)) continue;
      // An agent's shell wrapper: the command it was given is what matters.
      let cmd = p.cmd;
      const ev = /\beval '(.*?)'(?: < \/dev\/null| \\?&&|$)/.exec(cmd) ?? /^\S*sh -l?c (.*)$/.exec(cmd);
      if (ev) cmd = ev[1].replace(/^"(.*)"$/, "$1");
      // A wrapper too long to read to its end: what it is running says it.
      if (/shell-snapshots/.test(cmd)) cmd = rest.find((q) => q.ppid === p.pid)?.cmd ?? "a command";
      running.push({ cmd: cmd.trim().slice(0, 160), since: p.since });
    }
  }
  return { waits, running };
}
