const $ = (id) => document.getElementById(id);
const labels = {
  running: "Running",
  completed: "Completed",
  waiting: "Waiting",
  failed: "Failed",
  cancelled: "Canceled",
  idle: "Idle",
  starting: "Starting",
  preparing: "Preparing",
  queued: "Queued",
  interrupted: "Interrupted",
  rolled_back: "Rolled back",
};
const states = {
  ready: "Connected",
  connecting: "Syncing",
  auth: "T3 authentication failed",
  offline: "T3 offline",
  rpc_error: "Subscription failed",
  protocol: "Incompatible protocol",
};
const number = (n) => n.toLocaleString("en-US");
const time = (s) =>
  new Date(s).toLocaleString("en-US", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
function el(tag, cls, text) {
  const x = document.createElement(tag);
  if (cls) x.className = cls;
  if (text != null) x.textContent = text;
  return x;
}
let tag = "",
  rows = [],
  state = "",
  partial = true,
  busy = false,
  all = false,
  queued = false;
const open = new Set(),
  visible = new Set(),
  details = new Map(),
  cache = new Map();
const observer = new IntersectionObserver(
  (entries) => {
    let added = false;
    for (const e of entries) {
      if (!e.target.isConnected) continue;
      const id = e.target.dataset.id;
      if (e.isIntersecting) {
        visible.add(id);
        added = true;
      } else visible.delete(id);
    }
    if (added) request();
  },
  { rootMargin: "90px" },
);
function auth(yes) {
  $("login").hidden = yes;
  $("dashboard").hidden = $("logout").hidden = !yes;
  if (!yes) {
    tag = "";
    rows = [];
    visible.clear();
    cache.clear();
    observer.disconnect();
    details.clear();
    $("rows").replaceChildren();
    $("project").replaceChildren(new Option("All projects", ""));
    $("search").value = "";
  }
}
async function api(path, body) {
  const res = await fetch("/api/" + path, {
    method: body ? "POST" : "GET",
    headers: body
      ? { "Content-Type": "application/json" }
      : tag
        ? { "If-None-Match": tag }
        : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) auth(false);
  if (res.status === 304) return null;
  if (!res.ok) throw new Error(String(res.status));
  if (res.status === 204) return;
  const data = await res.json();
  if (path === "threads") tag = res.headers.get("etag") ?? "";
  return data;
}
function draw(id) {
  const box = details.get(id);
  if (!box) return;
  const item = cache.get(id),
    c = item?.context;
  box.replaceChildren();
  if (!item) {
    box.append(el("p", "metrics", "Loading…"));
    return;
  }
  if (!c) {
    box.append(
      el(
        "p",
        "metrics",
        item.error
          ? "Usage temporarily unavailable"
          : item.incomplete
            ? "Incomplete history"
            : "No usage reported",
      ),
    );
    return;
  }
  const metrics = el("div", "metrics");
  const p = c.usedPercentage;
  metrics.append(
    el(
      "span",
      "value",
      number(c.usedTokens) +
        " / " +
        (c.maxTokens ? number(c.maxTokens) : "Unknown") +
        " tokens",
    ),
    el(
      "span",
      "",
      p == null
        ? "Unknown limit"
        : p.toFixed(1) + "% · Remaining tokens " + number(c.remainingTokens),
    ),
  );
  box.append(metrics);
  if (p != null) {
    const bar = el("progress", p >= 90 ? "full" : p >= 70 ? "high" : "");
    bar.max = 100;
    bar.value = p;
    bar.setAttribute("aria-label", "Context usage");
    box.append(bar);
  }
  const notes = [
    item.stale && "Stale",
    item.incomplete && "Incomplete history",
    item.usageUpdatedAt && "Reported " + time(item.usageUpdatedAt),
    c.autoCompactThreshold &&
      "Auto-compact at " + number(c.autoCompactThreshold),
  ];
  box.append(el("div", "more", notes.filter(Boolean).join(" · ")));
}
function render() {
  const query = $("search").value.trim().toLowerCase(),
    project = $("project").value;
  const list = rows.filter((r) => !project || r.projectId === project);
  const byId = new Map(list.map((r) => [r.threadId, r]));
  const counts = new Map(),
    matches = new Set();
  for (const r of list) {
    if (r.parentThreadId)
      counts.set(r.parentThreadId, (counts.get(r.parentThreadId) ?? 0) + 1);
    if (query && (r.project + " " + r.title).toLowerCase().includes(query)) {
      let cur = r;
      while (cur && !matches.has(cur.threadId)) {
        matches.add(cur.threadId);
        cur = byId.get(cur.parentThreadId);
      }
    }
  }
  observer.disconnect();
  visible.clear();
  details.clear();
  const groups = new Map(),
    shown = new Set();
  const section = $("rows");
  section.replaceChildren();
  for (const r of list) {
    const id = r.threadId,
      parent = r.parentThreadId;
    if (
      query
        ? !matches.has(id)
        : r.depth &&
          byId.has(parent) &&
          (!shown.has(parent) || !open.has(parent))
    )
      continue;
    shown.add(id);
    if (!groups.has(r.projectId)) {
      const group = el("div", "group");
      groups.set(r.projectId, group);
      section.append(el("h2", "", r.project), group);
    }
    const card = el(
      "article",
      r.depth > 1 ? "child deep" : r.depth ? "child" : "",
    );
    card.dataset.id = id;
    const line = el("div", "line"),
      label = el("div", "label");
    const title = el("span", "title", r.title);
    title.title = r.title;
    label.append(title);
    if (counts.has(id) && !query) {
      const btn = el(
        "button",
        "toggle",
        (open.has(id) ? "− " : "+ ") + counts.get(id),
      );
      btn.setAttribute("aria-expanded", String(open.has(id)));
      btn.setAttribute("aria-label", "Child threads of " + r.title);
      btn.onclick = () => {
        if (open.has(id)) open.delete(id);
        else open.add(id);
        render();
      };
      label.append(btn);
    }
    line.append(
      label,
      el(
        "span",
        "badge" + (r.status === "running" ? " live" : ""),
        (r.settled ? "Settled · " : "") + (labels[r.status] ?? r.status),
      ),
    );
    const info = el("div");
    details.set(id, info);
    card.append(line, el("div", "meta", r.provider + " / " + r.model), info);
    draw(id);
    groups.get(r.projectId).append(card);
    observer.observe(card);
  }
  if (!shown.size)
    section.append(
      el(
        "p",
        "meta",
        state !== "ready"
          ? "Waiting for T3 to sync…"
          : query
            ? "No matching threads"
            : "No unsettled threads",
      ),
    );
}
let timer;
function request() {
  clearTimeout(timer);
  timer = setTimeout(() => sync(false, false), 130);
}
function status() {
  $("sync").className = state === "ready" && !partial ? "" : "warn";
  $("sync").textContent = [
    states[state] ?? state,
    partial && "Partial list",
    rows.filter((t) => !t.depth).length + " root threads",
    rows.length + " threads",
  ]
    .filter(Boolean)
    .join(" · ");
}
async function sync(tree = true, refresh = false) {
  if (document.hidden || !$("login").hidden) return;
  if (busy) {
    queued = true;
    return;
  }
  busy = true;
  $("refresh").disabled = true;
  try {
    if (tree) {
      const data = await api("threads");
      if (data) {
        rows = data.threads;
        state = data.state;
        partial = data.partial;
        const ids = new Set(rows.map((r) => r.threadId));
        for (const id of cache.keys()) if (!ids.has(id)) cache.delete(id);
        const select = $("project"),
          prev = select.value;
        select.replaceChildren(new Option("All projects", ""));
        for (const [value, name] of new Map(
          rows.map((r) => [r.projectId, r.project]),
        ))
          select.add(new Option(name, value));
        select.value = Array.from(select.options).some((o) => o.value === prev)
          ? prev
          : "";
        auth(true);
        render();
      }
      auth(true);
      status();
    }
    const ids = [...visible];
    while (ids.length && !document.hidden) {
      const batch = ids.splice(0, 32);
      for (const u of await api("contexts", { ids: batch, refresh })) {
        cache.set(u.threadId, u);
        draw(u.threadId);
      }
    }
  } catch {
    if ($("login").hidden) $("dashboard").hidden = false;
    $("sync").className = "warn";
    $("sync").textContent = "Connection failed. Retrying…";
  } finally {
    busy = false;
    $("refresh").disabled = false;
    if (queued) {
      queued = false;
      request();
    }
  }
}
$("login").onsubmit = async (e) => {
  e.preventDefault();
  try {
    await api("login", { key: $("key").value });
    $("key").value = "";
    $("message").textContent = "";
    auth(true);
    await sync();
  } catch {
    $("message").textContent = "Check your access key and connection.";
  }
};
$("logout").onclick = async () => {
  try {
    await api("logout", {});
  } finally {
    auth(false);
  }
};
$("refresh").onclick = () => sync(false, true);
$("search").oninput = render;
$("project").onchange = render;
$("expand").onclick = () => {
  all = !all;
  open.clear();
  if (all) for (const r of rows) open.add(r.threadId);
  $("expand").textContent = all ? "Collapse all" : "Expand all";
  render();
};
document.addEventListener("visibilitychange", () => sync());
setInterval(() => sync(), 10000);
sync();
