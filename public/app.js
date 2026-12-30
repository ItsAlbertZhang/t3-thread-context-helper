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
  ready: "",
  connecting: "Syncing…",
  auth: "T3 authentication failed",
  offline: "T3 offline",
  rpc_error: "Subscription failed",
  protocol: "Incompatible protocol",
};
const number = (n) => n.toLocaleString("en-US");
function compact(n) {
  if (n < 1000) return String(n);
  if (n < 10000) return Math.round(n / 100) / 10 + "k";
  if (n < 999500) return Math.round(n / 1000) + "k";
  return Math.round(n / 100000) / 10 + "m";
}
function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

const expanded = new Set(),
  cache = new Map(),
  views = new Map(),
  visible = new Set();
let rows = [],
  tag = "",
  state = "connecting",
  partial = false,
  activeSync,
  queued,
  timer;
let current = null,
  hoverTimer;
const tooltip = $("detail");
function place(box, target, center = false) {
  const { width, height } = box.getBoundingClientRect();
  const rect = target.getBoundingClientRect();
  const x = center ? (rect.left + rect.right - width) / 2 : rect.right - width;
  const below = rect.bottom + 6;
  const y = below + height <= innerHeight - 10 ? below : rect.top - height - 6;
  box.style.left = Math.max(10, Math.min(x, innerWidth - width - 10)) + "px";
  box.style.top = Math.max(10, Math.min(y, innerHeight - height - 10)) + "px";
}
function hide() {
  clearTimeout(hoverTimer);
  current?.removeAttribute("aria-describedby");
  current?.classList.remove("current");
  current = null;
  tooltip.hidden = true;
}
function show(view) {
  hide();
  if (!view.meter.isConnected) return;
  current = view.meter;
  current.classList.add("current");
  current.setAttribute("aria-describedby", "detail");
  fillTooltip(view.row);
}
function fillTooltip(row) {
  const data = cache.get(row.threadId),
    c = data?.context;
  const title = el("strong", "", row.title);
  const status =
    (row.settled ? "Settled · " : "") + (labels[row.status] ?? row.status);
  tooltip.replaceChildren(title, el("p", "", row.project + " · " + status));
  if (c) {
    const ceiling = c.maxTokens != null ? " / " + number(c.maxTokens) : "";
    const amount = el(
      "p",
      "amount",
      number(c.usedTokens) + ceiling + " tokens",
    );
    if (c.usedPercentage != null)
      amount.append(el("strong", "", c.usedPercentage.toFixed(1) + "%"));
    tooltip.append(amount);
    if (c.remainingTokens != null)
      tooltip.append(
        el("p", "", number(c.remainingTokens) + " tokens remaining"),
      );
    if (c.autoCompactThreshold)
      tooltip.append(
        el("p", "", "Auto-compact at " + number(c.autoCompactThreshold)),
      );
  } else {
    tooltip.append(
      el(
        "p",
        "amount",
        !data
          ? "Loading…"
          : data.error
            ? "Could not load usage"
            : "No usage reported",
      ),
    );
  }
  tooltip.append(el("p", "context", row.provider + " / " + row.model));
  if (data?.usageUpdatedAt)
    tooltip.append(
      el("p", "", new Date(data.usageUpdatedAt).toLocaleString("en-US")),
    );
  if (data?.stale || data?.incomplete)
    tooltip.append(
      el("p", "", data.stale ? "Last known usage" : "Incomplete history"),
    );
  tooltip.hidden = false;
  place(tooltip, current);
}
function draw(view) {
  const { row, meter, bar, value, used, limit } = view;
  const data = cache.get(row.threadId),
    c = data?.context;
  const percent = c?.usedPercentage;
  meter.classList.toggle("unknown", percent == null);
  meter.classList.toggle("stale", !!(data?.stale || data?.incomplete));
  bar.value = percent ?? 0;
  const prefix = data?.stale || data?.incomplete ? "≈ " : "";
  used.textContent = c ? prefix + compact(c.usedTokens) : data ? "—" : "…";
  value.classList.toggle("single", !c?.maxTokens);
  limit.textContent = c?.maxTokens ? compact(c.maxTokens) : "";
  if (current === meter) fillTooltip(row);
}
function makeRow(row, hasChildren) {
  const id = row.threadId,
    element = el("div", "row" + (row.depth ? " child" : ""));
  element.dataset.id = id;
  const thread = el(hasChildren ? "button" : "div", "thread");
  const label = el("span", "label");
  label.style.setProperty("--indent", Math.min(4, row.depth) * 1.2 + "em");
  label.append(el("span", "name", row.title));
  const project = el("span", "project", row.project);
  thread.append(project, label);
  thread.onpointerenter = hide;
  if (hasChildren)
    thread.onclick = () => {
      hide();
      if (expanded.has(id)) expanded.delete(id);
      else expanded.add(id);
      render();
    };

  const meter = el("button", "meter"),
    bar = el("progress"),
    value = el("span", "value"),
    used = el("span", "used"),
    limit = el("span", "limit");
  bar.max = 100;
  bar.setAttribute("aria-hidden", "true");
  value.append(used, el("span", "slash", " / "), limit);
  meter.append(bar, value);
  meter.setAttribute("aria-label", "Context usage for " + row.title);
  element.append(thread, meter);
  const view = {
    row,
    element,
    thread,
    project,
    meter,
    bar,
    value,
    used,
    limit,
  };
  meter.onpointerenter = (e) => {
    if (e.pointerType !== "mouse") return;
    clearTimeout(hoverTimer);
    hoverTimer = setTimeout(() => show(view), 180);
  };
  meter.onpointerleave = (e) => {
    if (e.pointerType === "mouse") hide();
  };
  meter.onfocus = () => {
    if (meter.matches(":focus-visible")) show(view);
  };
  meter.onblur = hide;
  meter.onclick = (e) => {
    if (current === meter && e.pointerType !== "mouse") hide();
    else show(view);
  };
  return view;
}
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
  { rootMargin: "80px" },
);
function parents() {
  return new Set(rows.filter((r) => r.depth).map((r) => r.parentThreadId));
}
function render() {
  const query = $("search").value.trim().toLowerCase();
  const byId = new Map(rows.map((r) => [r.threadId, r]));
  const branches = parents(),
    matches = new Set();
  if (query)
    for (const row of rows) {
      if (!(row.title + " " + row.project).toLowerCase().includes(query))
        continue;
      let r = row;
      while (r && !matches.has(r.threadId)) {
        matches.add(r.threadId);
        r = byId.get(r.parentThreadId);
      }
    }
  const list = $("rows");
  const shown = new Set();
  let next = list.firstElementChild;
  for (const row of rows) {
    const id = row.threadId;
    if (
      query
        ? !matches.has(id)
        : row.depth &&
          (!shown.has(row.parentThreadId) || !expanded.has(row.parentThreadId))
    )
      continue;
    shown.add(id);
    const hasChildren = branches.has(id) && !query;
    let view = views.get(id);
    if (
      !view ||
      view.row.depth !== row.depth ||
      view.row.project !== row.project ||
      view.row.title !== row.title ||
      view.thread.hasAttribute("aria-expanded") !== hasChildren
    ) {
      if (view) remove(view);
      view = makeRow(row, hasChildren);
      views.set(id, view);
    }
    view.row = row;
    view.project.classList.toggle(
      "inherited",
      row.depth > 0 &&
        row.projectId === byId.get(row.parentThreadId)?.projectId,
    );
    if (hasChildren)
      view.thread.setAttribute("aria-expanded", String(expanded.has(id)));
    draw(view);
    if (view.element !== next)
      list.insertBefore(view.element, next?.isConnected ? next : null);
    next = view.element.nextElementSibling;
    observer.observe(view.element);
  }
  for (const [id, view] of views) if (!shown.has(id)) remove(view);
  function remove(view) {
    if (view.meter === current) hide();
    observer.unobserve(view.element);
    visible.delete(view.row.threadId);
    views.delete(view.row.threadId);
    if (view.element === next) next = view.element.nextElementSibling;
    view.element.remove();
  }
  $("expand").textContent = [...branches].every((id) => expanded.has(id))
    ? "Collapse all"
    : "Expand all";
  $("empty").hidden = shown.size > 0 || state !== "ready";
  $("empty").textContent = query
    ? "No matching threads"
    : "No unsettled threads";
}
function auth(yes) {
  $("login").hidden = yes;
  $("dashboard").hidden = !yes;
  if (!yes) {
    activeSync?.abort();
    activeSync = queued = undefined;
    clearTimeout(timer);
    hide();
    tag = "";
    rows = [];
    visible.clear();
    cache.clear();
    views.clear();
    expanded.clear();
    observer.disconnect();
    $("rows").replaceChildren();
    $("search").value = "";
    $("search").hidden = true;
  }
}
async function api(path, body, signal) {
  const res = await fetch("/api/" + path, {
    signal,
    method: body ? "POST" : "GET",
    headers: body
      ? { "Content-Type": "application/json" }
      : tag
        ? { "If-None-Match": tag }
        : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  signal?.throwIfAborted();
  if (res.status === 401) auth(false);
  if (res.status === 304) return null;
  if (!res.ok) throw new Error(String(res.status));
  if (res.status === 204) return;
  const data = await res.json();
  return path === "threads"
    ? { data, etag: res.headers.get("etag") ?? "" }
    : data;
}
function request() {
  clearTimeout(timer);
  timer = setTimeout(() => sync(false), 120);
}
async function sync(tree = true, refresh = false) {
  if (document.hidden || !$("login").hidden) return;
  if (activeSync) {
    // A visible-row update must not downgrade a pending tree or manual refresh.
    queued ??= { tree: false, refresh: false };
    queued.tree ||= tree;
    queued.refresh ||= refresh;
    return;
  }
  clearTimeout(timer);
  activeSync = new AbortController();
  const { signal } = activeSync;
  $("refresh").disabled = true;
  try {
    if (tree) {
      const response = await api("threads", undefined, signal);
      if (signal.aborted) return;
      auth(true);
      if (response) {
        const { data, etag } = response;
        tag = etag;
        rows = data.threads;
        state = data.state;
        partial = data.partial;
        const ids = new Set(rows.map((r) => r.threadId));
        for (const id of cache.keys()) if (!ids.has(id)) cache.delete(id);
        for (const id of expanded) if (!ids.has(id)) expanded.delete(id);
        render();
      }
      $("sync").textContent =
        state !== "ready"
          ? (states[state] ?? state)
          : partial
            ? "Syncing…"
            : "";
    }
    const ids = [...visible];
    while (ids.length && !document.hidden && $("login").hidden) {
      const batch = ids.splice(0, 32);
      const items = await api("contexts", { ids: batch, refresh }, signal);
      if (signal.aborted) return;
      for (const item of items) {
        cache.set(item.threadId, item);
        const view = views.get(item.threadId);
        if (view) draw(view);
      }
    }
  } catch {
    if (signal.aborted) return;
    if ($("login").hidden) $("dashboard").hidden = false;
    $("sync").textContent = "Connection failed. Retrying…";
  } finally {
    if (!signal.aborted) {
      activeSync = undefined;
      $("refresh").disabled = false;
      if (queued) {
        const next = queued;
        queued = undefined;
        void sync(next.tree, next.refresh);
      }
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
$("actions").ontoggle = () => {
  if ($("actions").matches(":popover-open"))
    place($("actions"), $("more"), true);
};
$("actions").onclick = () => $("actions").hidePopover();
$("logout").onclick = async () => {
  try {
    await api("logout", {});
  } finally {
    auth(false);
  }
};
$("refresh").onclick = () => sync(true, true);
function search(show) {
  $("search").hidden = !show;
  if (show) $("search").focus();
  else {
    $("search").value = "";
    render();
  }
}
$("find").onclick = () => search($("search").hidden);
$("search").oninput = render;
$("expand").onclick = () => {
  const ids = parents();
  const collapse = [...ids].every((id) => expanded.has(id));
  expanded.clear();
  if (!collapse) for (const id of ids) expanded.add(id);
  search(false);
};
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (current) hide();
    else if (!$("search").hidden) search(false);
  }
  if ((e.ctrlKey || e.metaKey) && e.key === "f" && !$("dashboard").hidden) {
    e.preventDefault();
    search(true);
  }
});
document.addEventListener("pointerdown", (e) => {
  if (!current?.contains(e.target)) hide();
});
window.addEventListener("scroll", hide, { passive: true });
window.addEventListener("resize", hide);
document.addEventListener("visibilitychange", () => sync());
setInterval(() => sync(), 10000);
sync();
