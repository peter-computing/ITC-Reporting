// LiveDashboards – dashboard editor.
//
// Editors (business power users) change how tabs look; their saves are drafts
// that an Admin reviews. Admins (DB admins / analysts) also own the data:
// connections, SQL queries, row limits, refresh intervals and key columns,
// create and delete tabs, publish or reject drafts, and manage roles.
(() => {
  "use strict";

  const FORMATS = ["text", "number", "currency", "percent", "date", "datetime", "status", "boolean", "multiline"];
  const AGGS = ["count", "distinct", "sum", "avg", "min", "max"];
  const AGG_LABEL = { count: "Count", distinct: "Distinct", sum: "Total", avg: "Average", min: "Min", max: "Max" };
  const COLORS = ["green", "yellow", "red", "gray", "blue"];
  const COLOR_HEX = { green: "#0ca30c", yellow: "#fab219", red: "#d03b3b", gray: "#9a9993", blue: "#2a78d6" };
  const NUMERIC = new Set(["number", "currency", "percent"]);
  // Settings only an Admin may change (the server enforces this too).
  const ADMIN_ONLY = ["Id", "Connection", "Query", "ChangeQuery", "MaxRows", "MaxRowsOrderBy", "KeyField", "PollMs", "DatesAreUtc"];

  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const clone = o => JSON.parse(JSON.stringify(o ?? null));
  const keyOf = id => String(id ?? "").toLowerCase().replace(/[^a-z0-9_-]/g, "_");
  const ago = iso => {
    const s = (Date.now() - new Date(iso)) / 1000;
    if (s < 90) return "just now";
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    return new Date(iso).toLocaleDateString();
  };

  // ---------------------------------------------------------------- state
  const S = {
    me: null, isAdmin: false,
    version: null, appTitle: "", connections: [], dashboards: [], drafts: [], decisions: [], warnings: [],
    view: "tabs", order: null,        // pending tab order (array of ids) while dragging the tab list
  };
  let E = null;                       // the tab being edited: { originalId, isNew, d, initial, draft, columns, sample, status }

  // ---------------------------------------------------------------- api
  async function api(method, url, body, timeoutMs = 60000) {
    const res = await fetch(url, {
      method, cache: "no-store", signal: AbortSignal.timeout(timeoutMs),
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch { /* empty body */ }
    if (!res.ok) {
      const err = new Error(data?.error || data?.detail || data?.title || `The server answered ${res.status}.`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  let toastTimer = null;
  function toast(msg, ok = false) {
    const t = $("toast");
    t.textContent = msg; t.hidden = false;
    t.style.borderLeftColor = ok ? "var(--good)" : "var(--critical)";
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ok ? 4000 : 9000);
  }

  // ---------------------------------------------------------------- start
  async function start() {
    try { S.me = await api("GET", "api/me?signin=true"); }
    catch (err) { return fatal(`Couldn't check your access: ${err.message}`); }
    if (!S.me.canEdit && !S.me.adminsConfigured && S.me.name) {
      return fatal(`No admin has been set up yet, and you're signed in as <b>${esc(S.me.name)}</b>.</p>
        <p>To make yourself the first admin, do one of these:</p>
        <ul><li>Open this page on the IIS server itself (http://localhost/…), then use <b>Security</b>.</li>
        <li>Or re-run the installer with <code>-EditorAdmins "${esc(S.me.name)}"</code>.</li>
        <li>Or edit <code>appsettings.json</code> on the server and set <code>"Admin": [ "${esc(S.me.name.replace(/\\/g, "\\\\"))}" ]</code> under <code>Security</code> &gt; <code>Roles</code>. It applies within a few seconds; then reload this page.</li></ul><p>`);
    }
    if (!S.me.canEdit) {
      return fatal(S.me.name
        ? `You're signed in as ${esc(S.me.name)}, but you don't have the Editor or Admin role. Ask an admin to add you.`
        : `You need the Editor or Admin role to use the editor.${S.me.signInAvailable ? "" : " Windows sign-in isn't enabled for this site yet; an admin can turn it on by re-running Install-IIS.ps1 with -EnableEditor."}`);
    }
    S.isAdmin = S.me.canAdmin;
    document.querySelectorAll(".admin-only").forEach(el => { el.hidden = !S.isAdmin; });
    $("who").textContent = `${S.me.name || (S.me.firstTimeSetup ? "Local administrator (first-time setup)" : "")} · ${S.isAdmin ? "Admin" : "Editor"}`;
    $("saveOrder").textContent = S.isAdmin ? "Publish order" : "Submit for review";
    $("edBody").hidden = false;
    await reload();
    const first = S.dashboards[0];
    if (first) openTab(first.Id ?? first.id); else if (S.isAdmin) openNewTab(); else renderEmpty();
  }

  function fatal(html) {
    const m = $("message");
    m.innerHTML = `<h2>Dashboard editor</h2><p>${html}</p><p><a href="./">Back to dashboards</a></p>`;
    m.hidden = false;
  }

  async function reload() {
    const st = await api("GET", "api/editor/state");
    Object.assign(S, {
      version: st.version, appTitle: st.appTitle, connections: st.connections,
      dashboards: st.dashboards || [], drafts: st.drafts || [], decisions: st.decisions || [], warnings: st.warnings || [],
    });
    $("appTitle").textContent = `· ${S.appTitle}`;
    const pending = S.drafts.length;
    $("reviewCount").textContent = pending; $("reviewCount").hidden = !pending;
    renderSide();
  }

  const prop = (o, name) => { if (!o) return undefined; const k = Object.keys(o).find(k => k.toLowerCase() === name.toLowerCase()); return k === undefined ? undefined : o[k]; };
  const draftFor = id => S.drafts.find(d => d.id === keyOf(id));
  const liveTab = id => S.dashboards.find(d => String(prop(d, "Id")).toLowerCase() === String(id).toLowerCase());

  // Config objects from the server may use any key casing; the editor works in the appsettings (PascalCase) shape.
  function normalizeTab(raw) {
    const d = {};
    for (const [k, v] of Object.entries(raw || {})) d[k.charAt(0).toUpperCase() + k.slice(1)] = v;
    d.Fields = (d.Fields || []).map(f => { const o = {}; for (const [k, v] of Object.entries(f)) o[k.charAt(0).toUpperCase() + k.slice(1)] = v; return o; });
    d.Summary = (d.Summary || []).map(s => { const o = {}; for (const [k, v] of Object.entries(s)) o[k.charAt(0).toUpperCase() + k.slice(1)] = v; return o; });
    if (d.Group) { const g = {}; for (const [k, v] of Object.entries(d.Group)) g[k.charAt(0).toUpperCase() + k.slice(1)] = v; d.Group = g; }
    d.Statuses = d.Statuses || {};
    for (const [k, v] of Object.entries(d.Statuses)) { const o = {}; for (const [kk, vv] of Object.entries(v || {})) o[kk.charAt(0).toUpperCase() + kk.slice(1)] = vv; d.Statuses[k] = o; }
    return d;
  }

  // ---------------------------------------------------------------- sidebar
  function shortOf(d) {
    if (d.ShortTitle) return String(d.ShortTitle).slice(0, 4);
    const words = String(d.Title || d.Id || "?").split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    return words.length > 1 ? words.slice(0, 4).map(w => w[0]).join("").toUpperCase() : (words[0] || "?").slice(0, 3);
  }

  function tabItems() {
    // Live tabs (in pending order if the list was dragged), plus new tabs that only exist as drafts.
    let tabs = S.dashboards.map(normalizeTab);
    if (S.order) tabs = S.order.map(id => tabs.find(t => t.Id === id)).filter(Boolean).concat(tabs.filter(t => !S.order.includes(t.Id)));
    const items = tabs.map(t => {
      const draft = draftFor(t.Id);
      return { id: t.Id, d: draft?.kind === "save" ? normalizeTab(draft.dashboard) : t, draft, live: true };
    });
    for (const dr of S.drafts) if (dr.kind === "save" && !dr.originalId)
      items.push({ id: dr.targetId, d: normalizeTab(dr.dashboard), draft: dr, live: false });
    return items;
  }

  function renderSide() {
    const current = E && (E.originalId || E.d.Id);
    $("tabList").innerHTML = tabItems().map(it => {
      const flag = !it.draft ? "" : it.draft.kind === "delete" ? `<span class="ed-flag del">Delete</span>`
        : !it.live ? `<span class="ed-flag new">New</span>` : `<span class="ed-flag">Draft</span>`;
      return `<li draggable="${it.live}" data-dtype="tab" data-dval="${esc(it.id)}" data-open="${esc(it.id)}"
                  aria-current="${S.view === "tabs" && current && String(current).toLowerCase() === String(it.id).toLowerCase()}">
        <span class="tab-short">${esc(shortOf(it.d))}</span><span class="t-title" title="${esc(it.d.Title)}">${esc(it.d.Title || it.id)}</span>${flag}</li>`;
    }).join("") || `<li class="ed-hint">No tabs yet.</li>`;
    $("orderBar").hidden = !S.order;
    const orderDraft = draftFor("__order__");
    $("activity").innerHTML =
      (orderDraft ? `<li><b>Tab order</b> change waiting for review (${esc(orderDraft.author)})</li>` : "") +
      (S.decisions.slice(0, 12).map(x => {
        const what = { published: "Published", "published-direct": "Published", rejected: "Rejected", discarded: "Discarded" }[x.Action] || x.Action;
        const tab = x.Kind === "order" ? "tab order" : `'${x.Tab}'`;
        const by = x.Action === "published-direct" ? `by ${x.By}` : `${x.Author ? `from ${x.Author}, ` : ""}by ${x.By}`;
        return `<li><b>${esc(what)}</b> ${esc(tab)} <span>${esc(by)} · ${esc(ago(x.Utc))}</span>${x.Note ? `<span class="note">“${esc(x.Note)}”</span>` : ""}</li>`;
      }).join("") || `<li>No activity yet.</li>`);
  }

  // ---------------------------------------------------------------- open a tab
  function confirmLeave() {
    return !E || JSON.stringify(E.d) === E.initial || confirm("You have unsaved changes to this tab. Discard them?");
  }

  function openTab(id) {
    if (!confirmLeave()) return;
    const live = liveTab(id), draft = draftFor(id);
    const d = draft?.kind === "save" ? normalizeTab(draft.dashboard) : normalizeTab(live);
    E = { originalId: live ? prop(live, "Id") : null, isNew: !live, d, draft, columns: [], sample: [], status: "" };
    if (!live && draft) E.originalId = null;
    E.initial = JSON.stringify(E.d);
    S.view = "tabs"; setNav();
    renderEditor();
    if (live || S.isAdmin) loadColumns(true);
  }

  function openNewTab() {
    if (!confirmLeave()) return;
    E = {
      originalId: null, isNew: true, draft: null, columns: [], sample: [], status: "",
      d: { Id: "", Title: "", Connection: S.connections[0] || "", Query: "", MaxRows: 1000, KeyField: "",
           Fields: [], Summary: [{ Label: "Rows", Agg: "count" }], Statuses: {} },
    };
    E.initial = JSON.stringify(E.d);
    S.view = "tabs"; setNav();
    renderEditor();
  }

  function renderEmpty() {
    $("main").innerHTML = `<section class="card ed-sec"><p>There are no tabs yet. An admin creates tabs (they own the data sources); you can then design them here.</p></section>`;
  }

  // ---------------------------------------------------------------- columns + sample
  async function loadColumns(quiet = false) {
    if (!E) return;
    const d = E.d;
    E.status = "Loading columns…"; renderStatus();
    try {
      let res;
      if (S.isAdmin) {
        if (!d.Connection || !d.Query?.trim()) { E.status = ""; renderStatus(); if (!quiet) toast("Choose a connection and enter a query first."); return; }
        res = await api("POST", "api/admin/describe", { connection: d.Connection, query: d.Query });
      } else {
        res = await api("GET", `api/editor/tabs/${encodeURIComponent(E.originalId)}/sample`);
      }
      E.columns = (res.columns || []).map(c => ({ name: c.name, sqlType: c.sqlType, format: c.format }));
      E.sample = res.rows || [];
      E.status = `${E.columns.length} columns · ${E.sample.length} sample rows`;
      if (!d.Fields.length) autoLayout();
    } catch (err) {
      E.status = `⚠ ${err.message}`;
    }
    renderEditor();
  }

  // First load of a new tab: start with every column, sensible formats and guesses.
  function autoLayout() {
    const d = E.d;
    d.Fields = E.columns.map((c, i) => ({ Field: c.name, Label: humanize(c.name), Format: c.format || "text", Grid: i < 8, Detail: true }));
    const key = E.columns.find(c => /(^id$|_id$|^key$|_key$|number$|^no$)/i.test(c.name)) || E.columns[0];
    if (key && !d.KeyField) d.KeyField = key.name;
    const title = E.columns.find(c => c.format === "text" && c.name !== d.KeyField);
    if (title && !d.TitleField) d.TitleField = title.name;
    if (!d.Id && d.Title) d.Id = slug(d.Title);
  }
  const humanize = k => String(k).replace(/_/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/\s+/g, " ").trim().replace(/^./, c => c.toUpperCase());
  const slug = t => String(t).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);

  const allColumnNames = () => {
    const names = E.columns.map(c => c.name);
    for (const f of E.d.Fields) if (!names.includes(f.Field)) names.push(f.Field);
    return names;
  };
  const sqlTypeOf = name => E.columns.find(c => c.name === name)?.sqlType || "";

  // ---------------------------------------------------------------- render editor
  function setNav() {
    document.querySelectorAll(".ed-nav button").forEach(b => b.setAttribute("aria-current", b.dataset.view === S.view ? "page" : "false"));
    renderSide();
  }

  const opt = (value, label, selected) => `<option value="${esc(value)}"${selected ? " selected" : ""}>${esc(label)}</option>`;
  const colOptions = (selected, blank = "(none)") =>
    opt("", blank, !selected) + allColumnNames().map(n => opt(n, n, n === selected)).join("");

  function renderEditor() {
    if (!E) return;
    const d = E.d, admin = S.isAdmin, lock = admin ? "" : " disabled";
    const draftBanner = E.draft
      ? `<div class="card ed-banner warn">Showing the <b>draft</b> by ${esc(E.draft.author)} (${esc(ago(E.draft.createdUtc))})${E.draft.note ? `: “${esc(E.draft.note)}”` : ""}. The live dashboards still show the published version${admin ? " until you publish it" : " until an admin publishes it"}.</div>` : "";
    const warn = S.warnings.map(w => `<div class="card ed-banner bad">${esc(w)}</div>`).join("");
    const ob = String(d.MaxRowsOrderBy || "").trim().split(/\s+/);
    const obCol = ob[0] || "", obDesc = /desc/i.test(ob[1] || "");

    $("main").innerHTML = `${warn}${draftBanner}
      <section class="card ed-sec">
        <div class="ed-sec-head"><h2>Data source</h2><span class="ed-lock">${admin ? "Admins only. Editors see these settings read-only." : "🔒 Set by an admin"}</span></div>
        <div class="ed-form">
          <label class="ed-field">Tab id <small>Used in links (#id). Letters, digits, - and _</small><input type="text" data-bind="Id" value="${esc(d.Id)}"${lock}></label>
          <label class="ed-field">Connection<select data-bind="Connection"${lock}>${S.connections.map(c => opt(c, c, c === d.Connection)).join("")}</select></label>
          <label class="ed-field">Row limit <small>Most rows loaded (0 = no limit)</small><input type="number" min="0" data-bind="MaxRows" data-num value="${esc(d.MaxRows ?? "")}" placeholder="App default"${lock}></label>
          <label class="ed-field">Refresh every (seconds)<input type="number" min="1" data-bind="PollMs" data-seconds value="${d.PollMs ? d.PollMs / 1000 : ""}" placeholder="App default"${lock}></label>
          <label class="ed-field">Key column <small>Unique for each row</small><select data-bind="KeyField"${lock}>${colOptions(d.KeyField, "(choose)")}</select></label>
          <div class="ed-field">Keep rows by <small>Which rows to keep at the limit</small>
            <div class="ed-row"><select data-ob="col"${lock}>${colOptions(obCol, "(any order)")}</select><label class="ed-check"><input type="checkbox" data-ob="desc"${obDesc ? " checked" : ""}${lock}> Newest/highest first</label></div></div>
          <div class="ed-field wide">SQL query
            ${admin ? `<textarea data-bind="Query" spellcheck="false" placeholder="SELECT ... FROM dbo.MyView">${esc(d.Query)}</textarea>`
                    : `<pre class="ed-query-ro">${esc(d.Query)}</pre>`}
          </div>
        </div>
        <div class="ed-row" style="margin-top:10px">
          <button type="button" class="tool-btn" data-act="load">${admin ? "Load columns from query" : "Refresh columns & sample"}</button>
          <span class="ed-status" id="edStatus"></span>
        </div>
      </section>

      <section class="card ed-sec">
        <div class="ed-sec-head"><h2>Tab</h2></div>
        <div class="ed-form">
          <label class="ed-field">Title<input type="text" data-bind="Title" value="${esc(d.Title)}"></label>
          <label class="ed-field">Short title <small>Badge, up to 4 characters</small><input type="text" maxlength="4" data-bind="ShortTitle" value="${esc(d.ShortTitle)}" placeholder="${esc(shortOf(d))}"></label>
          <label class="ed-field">Detail pane heading<select data-bind="TitleField">${colOptions(d.TitleField)}</select></label>
          <div class="ed-field">Default sort<div class="ed-row"><select data-bind="DefaultSort">${colOptions(d.DefaultSort)}</select>
            <label class="ed-check"><input type="checkbox" data-bind="DefaultSortDescending"${d.DefaultSortDescending ? " checked" : ""}> Descending</label></div></div>
          <label class="ed-field">Related rows <small>Detail pane lists rows sharing this value</small><select data-group="Field">${colOptions(d.Group?.Field)}</select></label>
          <label class="ed-field">Related rows: share of<select data-group="ValueField">${colOptions(d.Group?.ValueField)}</select></label>
          <label class="ed-field">Currency<input type="text" maxlength="3" data-bind="CurrencyCode" value="${esc(d.CurrencyCode ?? "USD")}"></label>
          <label class="ed-field">Auto-rotate time (seconds)<input type="number" min="5" data-bind="RotationSeconds" data-num value="${esc(d.RotationSeconds ?? "")}" placeholder="App default"></label>
          <label class="ed-check" style="align-self:end"><input type="checkbox" data-bind="IncludeInRotation"${d.IncludeInRotation === false ? "" : " checked"}> Include in auto-rotate</label>
        </div>
      </section>

      <section class="card ed-sec">
        <div class="ed-sec-head"><h2>Columns</h2><span class="ed-lock">Drag columns in, drag rows to reorder</span></div>
        <ul class="ed-palette" data-zone="palette">${paletteHtml()}</ul>
        <ul class="ed-zone" id="fieldZone" data-zone="fields" data-empty="Drag columns here (or press + on a column).">${d.Fields.map(fieldHtml).join("")}</ul>
      </section>

      <section class="card ed-sec">
        <div class="ed-sec-head"><h2>Summary tiles</h2>
          <span class="ed-row"><span class="ed-lock">Drag a column here for a total</span><button type="button" class="tool-btn small" data-act="add-count">+ Row count tile</button></span></div>
        <ul class="ed-zone" id="tileZone" data-zone="tiles" data-empty="Drag a column here to add a tile.">${d.Summary.map(tileHtml).join("")}</ul>
      </section>

      ${statusesHtml()}

      <section class="card ed-sec">
        <div class="ed-sec-head"><h2>Preview</h2><span class="ed-lock">${E.sample.length ? `First ${E.sample.length} rows from the query; totals cover these rows only` : "Load columns to see a preview"}</span></div>
        <div class="ed-preview">${previewHtml()}</div>
      </section>

      <div class="ed-actions">
        <span class="ed-status" id="saveStatus"></span>
        <span class="spacer"></span>
        <button type="button" class="tool-btn" data-act="json">View JSON</button>
        ${E.draft ? `<button type="button" class="tool-btn" data-act="discard">Discard draft</button>` : ""}
        ${admin && !E.isNew ? `<button type="button" class="tool-btn danger" data-act="delete">Delete tab</button>` : ""}
        ${admin ? `<button type="button" class="tool-btn primary" data-act="publish">${E.isNew ? "Create & publish" : "Publish"}</button>`
                : `<input type="text" id="reviewNote" placeholder="Note for the reviewer (optional)"><button type="button" class="tool-btn primary" data-act="submit">Submit for review</button>`}
      </div>`;
    renderStatus();
    renderSide();
  }

  function renderStatus() {
    const s = $("edStatus"); if (!s || !E) return;
    s.textContent = E.status || "";
    s.className = "ed-status" + (E.status?.startsWith("⚠") ? " bad" : "");
  }

  function paletteHtml() {
    const used = new Set(E.d.Fields.map(f => f.Field));
    return E.columns.filter(c => !used.has(c.name)).map(c =>
      `<li class="chip" draggable="true" data-dtype="col" data-dval="${esc(c.name)}" title="${esc(c.sqlType)}">
        <b>${esc(c.name)}</b><small>${esc(c.sqlType)}</small><button type="button" data-act="add-col" data-col="${esc(c.name)}" aria-label="Add ${esc(c.name)}">+</button></li>`).join("");
  }

  function fieldHtml(f, i) {
    return `<li class="fld" draggable="true" data-dtype="field" data-dval="${i}" data-i="${i}">
      <span class="grip" aria-hidden="true">⋮⋮</span>
      <div class="fld-name"><b title="${esc(f.Field)}">${esc(f.Field)}</b><small>${esc(sqlTypeOf(f.Field))}</small></div>
      <input type="text" data-f="Label" value="${esc(f.Label ?? "")}" placeholder="${esc(humanize(f.Field))}" aria-label="Label for ${esc(f.Field)}">
      <select data-f="Format" aria-label="Format">${FORMATS.map(x => opt(x, x, x === (f.Format || "text"))).join("")}</select>
      <label class="ed-check"><input type="checkbox" data-f="Grid"${f.Grid !== false ? " checked" : ""}> Grid</label>
      <label class="ed-check"><input type="checkbox" data-f="Detail"${f.Detail !== false ? " checked" : ""}> Detail</label>
      <select data-f="Aggregate" aria-label="Total under the column">${opt("", "No total", !f.Aggregate)}${AGGS.map(a => opt(a, AGG_LABEL[a], a === f.Aggregate)).join("")}</select>
      <label class="ed-check" title="Include in Excel/PDF exports"><input type="checkbox" data-f="Export"${f.Export !== false ? " checked" : ""}> Export</label>
      <span class="fld-tools">
        <button type="button" class="icon-btn" data-act="up" aria-label="Move up">↑</button>
        <button type="button" class="icon-btn" data-act="down" aria-label="Move down">↓</button>
        <button type="button" class="icon-btn" data-act="to-tile" title="Add a summary tile for this column">+ Tile</button>
        <button type="button" class="icon-btn danger" data-act="remove" aria-label="Remove ${esc(f.Field)}">×</button>
      </span></li>`;
  }

  function tileHtml(t, i) {
    return `<li class="tile" draggable="true" data-dtype="tile" data-dval="${i}" data-i="${i}">
      <span class="grip" aria-hidden="true">⋮⋮</span>
      <input type="text" data-t="Label" value="${esc(t.Label)}" placeholder="Label" aria-label="Tile label">
      <select data-t="Agg" aria-label="Aggregation">${AGGS.map(a => opt(a, AGG_LABEL[a], a === (t.Agg || "count"))).join("")}</select>
      <select data-t="Field" aria-label="Column">${opt("", "(all rows)", !t.Field)}${allColumnNames().map(n => opt(n, n, n === t.Field)).join("")}</select>
      <select data-t="MatchField" aria-label="Only rows where">${opt("", "Only rows where…", !t.MatchField && !t.Match)}${allColumnNames().map(n => opt(n, `${n} =`, n === (t.MatchField || (t.Match != null ? t.Field : null)))).join("")}</select>
      <input type="text" data-t="Match" value="${esc(t.Match ?? "")}" placeholder="value" aria-label="Match value">
      <span class="fld-tools">
        <button type="button" class="icon-btn" data-act="tup" aria-label="Move up">↑</button>
        <button type="button" class="icon-btn" data-act="tdown" aria-label="Move down">↓</button>
        <button type="button" class="icon-btn danger" data-act="tremove" aria-label="Remove tile">×</button>
      </span></li>`;
  }

  function statusesHtml() {
    const statusFields = E.d.Fields.filter(f => f.Format === "status");
    if (!statusFields.length) return "";
    const rows = Object.entries(E.d.Statuses || {});
    return `<section class="card ed-sec">
      <div class="ed-sec-head"><h2>Status colors</h2>
        <span class="ed-row"><button type="button" class="tool-btn small" data-act="status-sample">Add values from sample</button>
        <button type="button" class="tool-btn small" data-act="status-add">+ Add value</button></span></div>
      <table class="ed-table"><thead><tr><th>Value in the data</th><th>Shown as</th><th>Color</th><th></th></tr></thead><tbody>
      ${rows.map(([value, s], i) => {
        const color = String(s.Color || "gray");
        const named = COLORS.includes(color.toLowerCase());
        return `<tr data-si="${i}">
          <td><input type="text" data-s="value" value="${esc(value)}" placeholder="* = any other value"></td>
          <td><input type="text" data-s="Label" value="${esc(s.Label ?? "")}" placeholder="${esc(value === "*" ? "(the value itself)" : value)}"></td>
          <td><span class="ed-swatch" style="background:${esc(COLOR_HEX[color.toLowerCase()] || color)}"></span>
              <select data-s="ColorName">${COLORS.map(c => opt(c, c, named && c === color.toLowerCase())).join("")}${opt("custom", "custom…", !named)}</select>
              ${named ? "" : `<input type="text" data-s="Color" value="${esc(color)}" placeholder="#8e44ad" size="8">`}</td>
          <td><button type="button" class="icon-btn danger" data-act="status-remove" aria-label="Remove">×</button></td></tr>`;
      }).join("")}
      </tbody></table></section>`;
  }

  // ---------------------------------------------------------------- preview
  function fmtPreview(v, format) {
    if (v == null || v === "") return "—";
    try {
      switch (format) {
        case "number":   return typeof v === "number" ? v.toLocaleString() : esc(v);
        case "currency": return typeof v === "number" ? v.toLocaleString(undefined, { style: "currency", currency: E.d.CurrencyCode || "USD", maximumFractionDigits: 0 }) : esc(v);
        case "percent":  return typeof v === "number" ? (v * 100).toLocaleString(undefined, { maximumFractionDigits: 1 }) + "%" : esc(v);
        case "date":     { const [y, m, d] = String(v).slice(0, 10).split("-").map(Number); return y ? new Date(y, m - 1, d).toLocaleDateString() : esc(v); }
        case "datetime": { const d = new Date(v); return isNaN(d) ? esc(v) : d.toLocaleString(); }
        case "boolean":  return v === true || v === 1 ? "Yes" : "No";
        case "status": {
          const st = statusFor(v);
          return `<span class="ed-swatch" style="background:${esc(st.hex)}"></span>${esc(st.label)}`;
        }
        default: return esc(v);
      }
    } catch { return esc(v); }
  }
  function statusFor(v) {
    const map = E.d.Statuses || {};
    const key = Object.keys(map).find(k => k.toLowerCase() === String(v).toLowerCase());
    const s = key != null ? map[key] : map["*"] || {};
    const color = String(s.Color || "gray").toLowerCase();
    return { label: (key != null && s.Label) || String(v), hex: COLOR_HEX[color] || s.Color || COLOR_HEX.gray };
  }
  function aggregate(values, agg) {
    const present = values.filter(v => v != null && v !== "");
    const nums = present.filter(v => typeof v === "number");
    switch (agg) {
      case "count": return present.length;
      case "distinct": return new Set(present.map(v => String(v).toLowerCase())).size;
      case "sum": return nums.reduce((a, b) => a + b, 0);
      case "avg": return nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : null;
      case "min": case "max": { const s = [...present].sort((a, b) => a < b ? -1 : a > b ? 1 : 0); return agg === "min" ? s[0] : s[s.length - 1]; }
    }
    return null;
  }
  function previewHtml() {
    const grid = E.d.Fields.filter(f => f.Grid !== false);
    if (!grid.length || !E.sample.length) return `<p class="ed-hint">${grid.length ? "No sample rows yet." : "Tick “Grid” on at least one column."}</p>`;
    const hasTotals = grid.some(f => f.Aggregate);
    const totalFmt = (f) => f.Aggregate === "count" || f.Aggregate === "distinct" ? "number" : (f.Aggregate === "sum" || f.Aggregate === "avg") && !NUMERIC.has(f.Format) ? "number" : f.Format;
    return `<table class="ed-table"><thead><tr>${grid.map(f => `<th class="${NUMERIC.has(f.Format) ? "num" : ""}">${esc(f.Label || humanize(f.Field))}</th>`).join("")}</tr></thead>
      <tbody>${E.sample.map(r => `<tr>${grid.map(f => `<td class="${NUMERIC.has(f.Format) ? "num" : ""}">${fmtPreview(r[f.Field], f.Format)}</td>`).join("")}</tr>`).join("")}</tbody>
      ${hasTotals ? `<tfoot><tr>${grid.map(f => f.Aggregate
        ? `<td class="${NUMERIC.has(f.Format) ? "num" : ""}">${AGG_LABEL[f.Aggregate]} ${fmtPreview(aggregate(E.sample.map(r => r[f.Field]), f.Aggregate), totalFmt(f))}</td>` : "<td></td>").join("")}</tr></tfoot>` : ""}
    </table>`;
  }

  // ---------------------------------------------------------------- editing
  function changed(rerender = false) {
    if (rerender) renderEditor();
    else {
      const prev = document.querySelector(".ed-preview"); if (prev) prev.innerHTML = previewHtml();
      renderSide();
    }
    const s = $("saveStatus");
    if (s) { const dirty = JSON.stringify(E.d) !== E.initial; s.textContent = dirty ? "Unsaved changes" : ""; s.className = "ed-status"; }
  }

  function addField(name, at) {
    if (E.d.Fields.some(f => f.Field === name)) return;
    const c = E.columns.find(c => c.name === name);
    const f = { Field: name, Label: humanize(name), Format: c?.format || "text", Grid: true, Detail: true };
    E.d.Fields.splice(at ?? E.d.Fields.length, 0, f);
  }
  function addTile(name, at) {
    const f = E.d.Fields.find(f => f.Field === name);
    const fmt = f?.Format || E.columns.find(c => c.name === name)?.format || "text";
    const agg = NUMERIC.has(fmt) ? "sum" : "distinct";
    E.d.Summary.splice(at ?? E.d.Summary.length, 0, { Label: `${AGG_LABEL[agg]} ${f?.Label || humanize(name)}`, Agg: agg, Field: name });
  }
  const move = (arr, from, to) => { if (to < 0 || to >= arr.length || from === to) return; const [x] = arr.splice(from, 1); arr.splice(to, 0, x); };

  const main = $("main");
  main.addEventListener("input", e => {
    if (!E) return;
    const el = e.target, d = E.d;
    if (el.dataset.bind) {
      const k = el.dataset.bind;
      if (el.type === "checkbox") d[k] = el.checked;
      else if ("seconds" in el.dataset) { const v = parseFloat(el.value); if (v > 0) d[k] = Math.round(v * 1000); else delete d[k]; }
      else if ("num" in el.dataset) { const v = parseInt(el.value, 10); if (!isNaN(v)) d[k] = v; else delete d[k]; }
      else if (el.value === "" && k !== "Query" && k !== "Title" && k !== "Id") delete d[k];
      else d[k] = el.value;
      if (k === "Title" && E.isNew && (!d.Id || d.Id === slug(E.lastTitle || ""))) { d.Id = slug(el.value); const idIn = main.querySelector('[data-bind="Id"]'); if (idIn) idIn.value = d.Id; }
      if (k === "Title") E.lastTitle = el.value;
      return changed();
    }
    if (el.dataset.ob) {
      const col = main.querySelector('[data-ob="col"]').value, desc = main.querySelector('[data-ob="desc"]').checked;
      if (col) d.MaxRowsOrderBy = `${col}${desc ? " DESC" : ""}`; else delete d.MaxRowsOrderBy;
      return changed();
    }
    if (el.dataset.group) {
      d.Group = d.Group || {};
      if (el.value) d.Group[el.dataset.group] = el.value; else delete d.Group[el.dataset.group];
      if (!d.Group.Field) delete d.Group;
      return changed();
    }
    const fld = el.closest(".fld");
    if (fld && el.dataset.f) {
      const f = d.Fields[+fld.dataset.i], k = el.dataset.f;
      if (el.type === "checkbox") f[k] = el.checked;
      else if (el.value === "") delete f[k];
      else f[k] = el.value;
      return changed(k === "Format");        // a status format adds the status colors section
    }
    const tile = el.closest(".tile");
    if (tile && el.dataset.t) {
      const t = d.Summary[+tile.dataset.i], k = el.dataset.t;
      if (el.value === "") delete t[k]; else t[k] = el.value;
      return changed();
    }
    const srow = el.closest("tr[data-si]");
    if (srow && el.dataset.s) {
      const entries = Object.entries(d.Statuses || {});
      const i = +srow.dataset.si;
      let [value, s] = entries[i];
      s = { ...s };
      if (el.dataset.s === "value") value = el.value;
      else if (el.dataset.s === "ColorName") s.Color = el.value === "custom" ? (COLOR_HEX[String(s.Color).toLowerCase()] ? "#8e44ad" : s.Color) : el.value;
      else if (el.value === "") delete s[el.dataset.s]; else s[el.dataset.s] = el.value;
      entries[i] = [value, s];
      d.Statuses = Object.fromEntries(entries);
      return changed(el.dataset.s === "ColorName");
    }
  });

  main.addEventListener("click", async e => {
    const btn = e.target.closest("button[data-act]");
    if (!btn || !E) return;
    const act = btn.dataset.act, d = E.d;
    const fi = +btn.closest(".fld")?.dataset.i, ti = +btn.closest(".tile")?.dataset.i;
    switch (act) {
      case "load": return loadColumns();
      case "add-col": addField(btn.dataset.col); return changed(true);
      case "up": move(d.Fields, fi, fi - 1); return changed(true);
      case "down": move(d.Fields, fi, fi + 1); return changed(true);
      case "remove": d.Fields.splice(fi, 1); return changed(true);
      case "to-tile": addTile(d.Fields[fi].Field); return changed(true);
      case "add-count": d.Summary.push({ Label: "Rows", Agg: "count" }); return changed(true);
      case "tup": move(d.Summary, ti, ti - 1); return changed(true);
      case "tdown": move(d.Summary, ti, ti + 1); return changed(true);
      case "tremove": d.Summary.splice(ti, 1); return changed(true);
      case "status-add": d.Statuses = { ...d.Statuses, [uniqueKey(d.Statuses, "new value")]: { Color: "gray" } }; return changed(true);
      case "status-remove": { const en = Object.entries(d.Statuses); en.splice(+btn.closest("tr").dataset.si, 1); d.Statuses = Object.fromEntries(en); return changed(true); }
      case "status-sample": {
        const fields = d.Fields.filter(f => f.Format === "status").map(f => f.Field);
        const seen = new Set(Object.keys(d.Statuses).map(k => k.toLowerCase()));
        for (const r of E.sample) for (const f of fields) {
          const v = r[f]; if (v == null || v === "" || seen.has(String(v).toLowerCase())) continue;
          seen.add(String(v).toLowerCase()); d.Statuses[String(v)] = { Label: humanize(v), Color: "gray" };
        }
        if (!seen.has("*")) d.Statuses["*"] = { Color: "gray" };
        return changed(true);
      }
      case "json": $("jsonText").textContent = JSON.stringify(payload(), null, 2); $("jsonDialog").showModal(); return;
      case "publish": return save(true);
      case "submit": return save(false);
      case "discard": return discardDraft(E.draft);
      case "delete": return deleteTab(btn);
    }
  });
  const uniqueKey = (obj, base) => { let k = base, n = 2; while (k in obj) k = `${base} ${n++}`; return k; };

  // What gets saved: the editor's copy, with empty values and the editor-only "Statuses" cleanup.
  function payload() {
    const d = clone(E.d);
    if (d.Statuses && !Object.keys(d.Statuses).length) delete d.Statuses;
    for (const f of d.Fields) { if (!f.Label) delete f.Label; if (!f.Aggregate) delete f.Aggregate; }
    for (const t of d.Summary) for (const k of Object.keys(t)) if (t[k] === "" || t[k] == null) delete t[k];
    return d;
  }

  async function save(publish) {
    const status = $("saveStatus");
    status.textContent = publish ? "Publishing…" : "Submitting…"; status.className = "ed-status";
    try {
      const note = $("reviewNote")?.value || null;
      const res = await api("POST", "api/editor/save", { version: S.version, originalId: E.originalId, dashboard: payload(), publish, note });
      const id = E.d.Id;
      E.initial = JSON.stringify(E.d);
      await reload();
      toast(res.published ? "Published. Open dashboards update within a few seconds." : "Submitted for review. An admin will publish or reject it.", true);
      E = null; openTab(id);
    } catch (err) {
      status.textContent = err.message; status.className = "ed-status bad";
      if (err.status === 409) toast(`${err.message} Use View JSON to copy your changes before reloading.`);
    }
  }

  async function discardDraft(draft) {
    if (!draft || !confirm("Discard this draft? The published tab stays as it is.")) return;
    try {
      await api("POST", `api/editor/drafts/${encodeURIComponent(draft.id)}/discard`);
      await reload();
      toast("Draft discarded.", true);
      const id = draft.originalId || null;
      E = null;
      if (id) openTab(id); else if (S.dashboards[0]) openTab(prop(S.dashboards[0], "Id")); else renderEmpty();
    } catch (err) { toast(err.message); }
  }

  async function deleteTab(btn) {
    if (btn.dataset.confirm !== "1") { btn.dataset.confirm = "1"; btn.textContent = "Click again to delete"; setTimeout(() => { btn.dataset.confirm = ""; btn.textContent = "Delete tab"; }, 4000); return; }
    try {
      await api("POST", "api/admin/delete", { version: S.version, id: E.originalId });
      await reload();
      toast("Tab deleted.", true);
      E = null;
      if (S.dashboards[0]) openTab(prop(S.dashboards[0], "Id")); else openNewTab();
    } catch (err) { toast(err.message); }
  }

  // ---------------------------------------------------------------- drag & drop
  let drag = null;
  document.addEventListener("dragstart", e => {
    const el = e.target.closest?.('[draggable="true"]');
    if (!el) return;
    drag = { type: el.dataset.dtype, value: el.dataset.dval, el };
    e.dataTransfer.effectAllowed = "copyMove";
    e.dataTransfer.setData("text/plain", el.dataset.dval);
    requestAnimationFrame(() => el.classList.add("dragging"));
  });
  document.addEventListener("dragend", () => { drag?.el.classList.remove("dragging"); drag = null; clearMarkers(); });

  const ACCEPTS = { fields: ["col", "field"], tiles: ["col", "field", "tile"], tabs: ["tab"], palette: ["field"] };
  function clearMarkers() {
    document.querySelectorAll(".drop-marker").forEach(m => m.remove());
    document.querySelectorAll(".ed-zone.over, .ed-palette.over, .ed-tablist.over").forEach(z => z.classList.remove("over"));
  }
  function dropIndex(zone, y) {
    const items = [...zone.children].filter(c => c.dataset.dval != null && !c.classList.contains("drop-marker"));
    for (let i = 0; i < items.length; i++) {
      const r = items[i].getBoundingClientRect();
      if (y < r.top + r.height / 2) return { index: i, before: items[i] };
    }
    return { index: items.length, before: null };
  }
  document.addEventListener("dragover", e => {
    const zone = e.target.closest?.("[data-zone]");
    if (!zone || !drag || !ACCEPTS[zone.dataset.zone]?.includes(drag.type)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = drag.type === "col" || (drag.type === "field" && zone.dataset.zone === "tiles") ? "copy" : "move";
    clearMarkers(); zone.classList.add("over");
    if (zone.dataset.zone === "palette") return;
    const { before } = dropIndex(zone, e.clientY);
    const marker = document.createElement("li"); marker.className = "drop-marker";
    zone.insertBefore(marker, before);
  });
  document.addEventListener("drop", e => {
    const zone = e.target.closest?.("[data-zone]");
    if (!zone || !drag || !ACCEPTS[zone.dataset.zone]?.includes(drag.type)) return;
    e.preventDefault();
    const { index } = dropIndex(zone, e.clientY);
    const z = zone.dataset.zone, t = drag.type, v = drag.value;
    clearMarkers();
    if (z === "tabs") return reorderTabs(v, index);
    if (!E) return;
    const d = E.d;
    if (z === "fields" && t === "col") addField(v, index);
    else if (z === "fields" && t === "field") { const from = +v; move(d.Fields, from, from < index ? index - 1 : index); }
    else if (z === "tiles" && t === "col") addTile(v, index);
    else if (z === "tiles" && t === "field") addTile(d.Fields[+v].Field, index);
    else if (z === "tiles" && t === "tile") { const from = +v; move(d.Summary, from, from < index ? index - 1 : index); }
    else if (z === "palette" && t === "field") d.Fields.splice(+v, 1);     // drag a column back out to remove it
    changed(true);
  });

  // ---------------------------------------------------------------- tab order
  function reorderTabs(id, index) {
    const ids = (S.order || S.dashboards.map(d => prop(d, "Id"))).slice();
    const from = ids.findIndex(x => String(x).toLowerCase() === String(id).toLowerCase());
    if (from < 0) return;
    move(ids, from, from < index ? index - 1 : index);
    const original = S.dashboards.map(d => prop(d, "Id"));
    S.order = ids.join("\n") === original.join("\n") ? null : ids;
    renderSide();
  }
  $("undoOrder").addEventListener("click", () => { S.order = null; renderSide(); });
  $("saveOrder").addEventListener("click", async () => {
    try {
      const res = await api("POST", "api/editor/order", { version: S.version, ids: S.order, publish: S.isAdmin });
      S.order = null;
      await reload();
      toast(res.published ? "Tab order published." : "Tab order submitted for review.", true);
    } catch (err) { toast(err.message); }
  });

  $("tabList").addEventListener("click", e => {
    const li = e.target.closest("li[data-open]");
    if (li) openTab(li.dataset.open);
  });
  $("newTab").addEventListener("click", openNewTab);
  document.querySelector("#jsonDialog [data-close]").addEventListener("click", () => $("jsonDialog").close());

  // ---------------------------------------------------------------- admin: review
  document.querySelector(".ed-nav").addEventListener("click", e => {
    const b = e.target.closest("button[data-view]");
    if (!b) return;
    if (b.dataset.view === "tabs") { S.view = "tabs"; setNav(); if (E) renderEditor(); else if (S.dashboards[0]) openTab(prop(S.dashboards[0], "Id")); return; }
    if (!confirmLeave()) return;
    E = null; S.view = b.dataset.view; setNav();
    ({ review: renderReview, connections: renderConnections, security: renderSecurity })[S.view]();
  });

  function diffLines(a, b) {
    // Line diff (LCS) between two JSON texts; small inputs, so the simple table is fine.
    const x = a.split("\n"), y = b.split("\n"), n = x.length, m = y.length;
    const L = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = x[i] === y[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    const out = []; let i = 0, j = 0;
    while (i < n && j < m) {
      if (x[i] === y[j]) { out.push(["ctx", x[i]]); i++; j++; }
      else if (L[i + 1][j] >= L[i][j + 1]) out.push(["del", x[i++]]);
      else out.push(["add", y[j++]]);
    }
    while (i < n) out.push(["del", x[i++]]);
    while (j < m) out.push(["add", y[j++]]);
    // keep 3 lines of context around changes
    const keep = out.map((l, k) => l[0] !== "ctx" || out.slice(Math.max(0, k - 3), k + 4).some(o => o[0] !== "ctx"));
    let html = "", skipped = false;
    out.forEach((l, k) => {
      if (keep[k]) { html += `<div class="${l[0]}">${l[0] === "add" ? "+ " : l[0] === "del" ? "- " : "  "}${esc(l[1])}</div>`; skipped = false; }
      else if (!skipped) { html += `<div class="ctx">  …</div>`; skipped = true; }
    });
    return html || `<div class="ctx">  (no differences)</div>`;
  }

  function renderReview() {
    const items = S.drafts;
    $("main").innerHTML = `<section class="card ed-sec"><div class="ed-sec-head"><h2>Waiting for review</h2>
        <span class="ed-lock">Publishing writes the change to the live dashboards</span></div>
      ${items.length ? `<div class="ed-card-list">${items.map(dr => {
        const title = dr.kind === "order" ? "Tab order" : (prop(dr.dashboard, "Title") || prop(dr.base, "Title") || dr.targetId);
        const what = { save: dr.originalId ? "Changes to" : "New tab", delete: "Delete", order: "Reorder" }[dr.kind];
        const before = dr.base ? JSON.stringify(dr.base, null, 2) : "";
        const after = dr.kind === "order" ? JSON.stringify(dr.order, null, 2) : dr.kind === "delete" ? "" : JSON.stringify(dr.dashboard, null, 2);
        const live = dr.originalId ? liveTab(dr.originalId) : null;
        const drift = dr.kind === "save" && live && dr.base && JSON.stringify(live) !== JSON.stringify(dr.base);
        return `<div class="card ed-card" data-draft="${esc(dr.id)}">
          <div><b>${esc(what)} ${esc(title)}</b></div>
          <div class="meta-line">From ${esc(dr.author)} · ${esc(ago(dr.createdUtc))}${dr.note ? ` · “${esc(dr.note)}”` : ""}</div>
          ${drift ? `<div class="ed-banner warn card">The published tab changed after this draft was made. Publishing applies the draft's presentation; the tab's data settings stay as currently published.</div>` : ""}
          <pre class="ed-diff">${diffLines(before, after)}</pre>
          <div class="ed-row">
            <input type="text" data-note placeholder="Note to ${esc(dr.author)} (optional)" style="flex:1 1 240px">
            ${dr.kind === "save" ? `<button type="button" class="tool-btn" data-rev="open">Open in editor</button>` : ""}
            <button type="button" class="tool-btn danger" data-rev="reject">Reject</button>
            <button type="button" class="tool-btn primary" data-rev="publish">Publish</button>
          </div></div>`;
      }).join("")}</div>` : `<p class="ed-hint">Nothing waiting for review.</p>`}</section>`;
  }

  main.addEventListener("click", async e => {
    const b = e.target.closest("button[data-rev]");
    if (!b) return;
    const card = b.closest("[data-draft]"), id = card.dataset.draft;
    const dr = S.drafts.find(d => d.id === id);
    if (b.dataset.rev === "open") { S.view = "tabs"; setNav(); return openTab(dr.originalId || dr.targetId); }
    const note = card.querySelector("[data-note]").value || null;
    try {
      await api("POST", `api/admin/drafts/${encodeURIComponent(id)}/${b.dataset.rev}`, { note });
      await reload();
      toast(b.dataset.rev === "publish" ? "Published. Open dashboards update within a few seconds." : "Draft rejected.", true);
      renderReview();
    } catch (err) { toast(err.message); }
  });

  // ---------------------------------------------------------------- admin: connections
  let C = null;
  async function renderConnections(selected) {
    try { C = await api("GET", "api/admin/connections"); } catch (err) { return toast(err.message); }
    const sel = selected !== undefined ? selected : C.connections[0]?.name ?? null;
    const cur = C.connections.find(c => c.name === sel);
    $("main").innerHTML = `<section class="card ed-sec">
        <div class="ed-sec-head"><h2>Connections</h2><button type="button" class="tool-btn" data-con="new">+ New connection</button></div>
        <table class="ed-table"><thead><tr><th>Name</th><th>Connection string</th><th>Used by</th></tr></thead><tbody>
        ${C.connections.map(c => `<tr data-con-row="${esc(c.name)}" style="cursor:pointer${c.name === sel ? ";background:var(--selected)" : ""}"><td><b>${esc(c.name)}</b></td>
          <td style="white-space:normal;word-break:break-all">${esc(c.connectionString)}</td><td>${esc(c.usedBy.join(", ") || "—")}</td></tr>`).join("") || `<tr><td colspan="3" class="ed-hint">No connections yet.</td></tr>`}
        </tbody></table></section>
      <section class="card ed-sec" id="conForm">
        <div class="ed-sec-head"><h2>${cur ? `Edit ${esc(cur.name)}` : "New connection"}</h2><span class="ed-lock">Passwords stay hidden: leave ******** to keep the saved one</span></div>
        <div class="ed-form">
          <label class="ed-field">Name<input type="text" id="conName" value="${esc(cur?.name ?? "")}" placeholder="FinanceDW"></label>
          <label class="ed-field wide">Connection string<textarea id="conString" spellcheck="false" placeholder="Server=sql01;Database=Finance;Trusted_Connection=True;Encrypt=True;TrustServerCertificate=True;ApplicationIntent=ReadOnly;">${esc(cur?.connectionString ?? "")}</textarea></label>
        </div>
        <div class="ed-row" style="margin-top:10px">
          <button type="button" class="tool-btn" data-con="test">Test connection</button>
          <span class="ed-status" id="conStatus"></span><span class="spacer" style="flex:1"></span>
          ${cur ? `<button type="button" class="tool-btn danger" data-con="delete">Delete</button>` : ""}
          <button type="button" class="tool-btn primary" data-con="save">Save</button>
        </div>
      </section>`;
    $("main").dataset.conOriginal = cur?.name ?? "";
  }
  main.addEventListener("click", async e => {
    const row = e.target.closest("tr[data-con-row]");
    if (row && S.view === "connections") return renderConnections(row.dataset.conRow);
    const b = e.target.closest("button[data-con]");
    if (!b) return;
    const original = $("main").dataset.conOriginal || null;
    const name = $("conName")?.value.trim(), cs = $("conString")?.value.trim();
    const status = $("conStatus");
    try {
      if (b.dataset.con === "new") return renderConnections(null);
      if (b.dataset.con === "test") {
        status.textContent = "Testing…"; status.className = "ed-status";
        const r = await api("POST", "api/admin/connections/test", { name: original, connectionString: cs });
        status.textContent = r.ok ? `✓ Connected to ${r.server} / ${r.database} as ${r.login}` : `✗ ${r.error}`;
        status.className = "ed-status " + (r.ok ? "good" : "bad");
        return;
      }
      if (b.dataset.con === "save") {
        await api("POST", "api/admin/connections", { version: C.version, originalName: original, name, connectionString: cs });
        await reload(); toast("Connection saved.", true); return renderConnections(name);
      }
      if (b.dataset.con === "delete") {
        if (!confirm(`Delete the connection '${original}'?`)) return;
        await api("POST", "api/admin/connections/delete", { version: C.version, name: original });
        await reload(); toast("Connection deleted.", true); return renderConnections();
      }
    } catch (err) { if (status) { status.textContent = err.message; status.className = "ed-status bad"; } else toast(err.message); }
  });

  // ---------------------------------------------------------------- admin: security roles
  let R = null;
  async function renderSecurity() {
    try { R = await api("GET", "api/admin/security"); } catch (err) { return toast(err.message); }
    R.edit = { viewer: [...R.roles.viewer], editor: [...R.roles.editor], admin: [...R.roles.admin] };
    drawSecurity();
  }
  const ROLE_INFO = {
    viewer: ["Viewer", "Can open the dashboards. Leave empty to let anyone who can reach the site view them without signing in."],
    editor: ["Editor", "Business power users: change how tabs look (columns, labels, formats, totals, tiles, statuses, order). Changes wait for an admin to publish."],
    admin: ["Admin", "DB admins and analysts: data sources, SQL queries, row limits, new and deleted tabs, publishing, connections and these roles."],
  };
  function drawSecurity(status) {
    $("main").innerHTML = `${R.signInAvailable ? "" : `<div class="card ed-banner bad">IIS Windows Authentication is off, so nobody can sign in and these roles can't take effect. Re-run Install-IIS.ps1 with -EnableEditor.</div>`}
      <section class="card ed-sec">
        <div class="ed-sec-head"><h2>Security roles</h2>
          <button type="button" class="tool-btn primary" data-sec="open">+ Add people or groups</button></div>
        <p class="ed-hint">You are ${esc(R.me)}. Admins can do everything Editors can, and Editors everything Viewers can. Changes save as soon as you add or remove someone.</p>
        <div class="ed-status" id="secStatus"></div>
        <table class="ed-table ed-members">
          <thead><tr><th>User or group</th><th>Role</th><th aria-label="Remove"></th></tr></thead>
          <tbody>${members().map(m => `<tr data-member="${esc(m.account)}">
              <td><b>${esc(m.account === "*" ? "Any signed-in user" : m.account)}</b>${m.account === "*" ? " <small>(*)</small>" : ""}</td>
              <td><select data-sec-role aria-label="Role for ${esc(m.account)}">${["viewer", "editor", "admin"].map(k => opt(k, ROLE_INFO[k][0], k === m.role)).join("")}</select></td>
              <td style="text-align:right"><button type="button" class="icon-btn danger" data-sec="remove" aria-label="Remove ${esc(m.account)}">×</button></td></tr>`).join("")
            || `<tr><td colspan="3" class="ed-hint">Nobody has been added yet.</td></tr>`}</tbody>
        </table>
        ${R.edit.viewer.length ? "" : `<p class="ed-hint">No Viewers are listed, so anyone who can reach the site can view the dashboards without signing in. Add a Viewer (a person, group, or * for any signed-in user) to require sign-in.</p>`}
        <details class="ed-legend"><summary>What each role can do</summary>
          <dl>${Object.values(ROLE_INFO).map(([t, h]) => `<dt>${t}</dt><dd>${esc(h)}</dd>`).join("")}</dl></details>
      </section>
      <dialog id="secDialog" class="ed-dialog ed-add-dialog" aria-labelledby="secDlgTitle">
        <form method="dialog" id="secForm">
          <h2 id="secDlgTitle">Add people or groups</h2>
          <label class="ed-field">Search Active Directory
            <input type="search" id="secSearch" autocomplete="off" placeholder="Name, account or e-mail (or DOMAIN\\name)"></label>
          <ul class="ed-results" id="secResults" role="listbox" aria-label="Search results"><li class="ed-hint">Type at least 2 characters.</li></ul>
          <div class="ed-picked" id="secPicked">Nothing selected</div>
          <fieldset class="ed-radios"><legend>Role</legend>
            ${Object.entries(ROLE_INFO).map(([k, [title, help]]) => `<label><input type="radio" name="secRole" value="${k}"${k === "editor" ? " checked" : ""}>
              <span><b>${title}</b><small>${esc(help)}</small></span></label>`).join("")}
          </fieldset>
          <div class="ed-status" id="secDlgStatus"></div>
          <div class="ed-row" style="justify-content:flex-end">
            <button type="button" class="tool-btn" data-sec="cancel">Cancel</button>
            <button type="button" class="tool-btn primary" data-sec="add" id="secAdd" disabled>Add</button>
          </div>
        </form>
      </dialog>`;
    if (status) setSecStatus(...status);
  }
  const RANK = { viewer: 1, editor: 2, admin: 3 };
  // One row per user/group, with their highest role (a name listed in several roles counts as the highest).
  function members() {
    const map = new Map();
    for (const k of ["viewer", "editor", "admin"]) for (const m of R.edit[k]) {
      const key = m.toLowerCase(), cur = map.get(key);
      if (!cur || RANK[k] > RANK[cur.role]) map.set(key, { account: cur?.account ?? m, role: k });
    }
    return [...map.values()].sort((a, b) => RANK[b.role] - RANK[a.role] || a.account.localeCompare(b.account));
  }
  function setRole(account, role) {   // role null = remove
    for (const k of ["viewer", "editor", "admin"]) R.edit[k] = R.edit[k].filter(m => m.toLowerCase() !== account.toLowerCase());
    if (role) R.edit[role].push(account);
  }
  main.addEventListener("change", e => {
    const sel = e.target.closest?.("select[data-sec-role]");
    if (!sel) return;
    const account = sel.closest("tr").dataset.member;
    setRole(account, sel.value);
    saveRoles(`${account} is now ${ROLE_INFO[sel.value][0]}.`);
  });
  function setSecStatus(text, kind) { const el = $("secStatus"); if (el) { el.textContent = text; el.className = `ed-status ${kind}`; } }

  // Adding or removing a member saves straight away.
  async function saveRoles(message) {
    try {
      const res = await api("POST", "api/admin/security", { version: R.version, roles: R.edit });
      R.version = S.version = res.version;
      R.roles = { viewer: [...R.edit.viewer], editor: [...R.edit.editor], admin: [...R.edit.admin] };
      drawSecurity([`${message} Saved; applies within a few seconds.`, "good"]);
      return true;
    } catch (err) {
      R.edit = { viewer: [...R.roles.viewer], editor: [...R.roles.editor], admin: [...R.roles.admin] };   // undo
      const msg = `Not saved: ${err.status === 409 ? "someone else changed the settings; reload the page and try again." : err.message}`;
      drawSecurity([msg, "bad"]);
      return msg;
    }
  }

  // ---- Add dialog: AD search + role radio buttons
  let picked = null, searchTimer = null, searchSeq = 0;
  function setPicked(p) {
    picked = p;
    $("secPicked").innerHTML = p ? `Selected: <b>${esc(p.name)}</b> <small>${esc(p.account)}</small>` : "Nothing selected";
    $("secAdd").disabled = !p;
    document.querySelectorAll("#secResults li[data-account]").forEach(li => li.setAttribute("aria-selected", String(!!p && li.dataset.account === p.account)));
  }
  function typedOption(q) {
    // Offer what was typed as-is when it looks like DOMAIN\name or "*".
    return q === "*" || /^[^\\\s][^\\]*\\[^\\]+$/.test(q) ? `<li role="option" data-account="${esc(q)}" data-name="${esc(q === "*" ? "Any signed-in user" : q)}" data-typed="1">
      <span class="kind">Typed</span><span class="who"><b>Use “${esc(q)}” as typed</b><small>${q === "*" ? "Anyone who signs in" : "Exact account or group name"}</small></span></li>` : "";
  }
  async function runSearch(q) {
    const list = $("secResults"), seq = ++searchSeq;
    const typed = typedOption(q);
    if (q.length < 2 || q === "*") { list.innerHTML = typed || `<li class="ed-hint">Type at least 2 characters.</li>`; return; }
    list.innerHTML = typed + `<li class="ed-hint">Searching…</li>`;
    let r;
    try { r = await api("GET", `api/admin/directory?q=${encodeURIComponent(q)}`, null, 12000); }
    catch (err) { r = { available: false, results: [], message: err.message }; }
    if (seq !== searchSeq || !$("secResults")) return;
    const rows = (r.results || []).map(x => `<li role="option" data-account="${esc(x.account)}" data-name="${esc(x.name)}">
        <span class="kind ${x.kind === "Group" ? "group" : "user"}">${x.kind === "Group" ? "Group" : "User"}</span>
        <span class="who"><b>${esc(x.name)}</b><small>${esc(x.account)}${x.detail ? ` · ${esc(x.detail)}` : ""}</small></span></li>`).join("");
    const note = !r.available ? `<li class="ed-hint">${esc(r.message || "Directory search isn't available.")} Type DOMAIN\\name instead.</li>`
      : !rows ? `<li class="ed-hint">No people or groups match “${esc(q)}”.</li>` : "";
    list.innerHTML = typed + rows + note;
    if (picked) setPicked(picked);
  }

  main.addEventListener("input", e => {
    if (e.target.id !== "secSearch") return;
    clearTimeout(searchTimer);
    const q = e.target.value.trim();
    searchTimer = setTimeout(() => runSearch(q), 300);
  });
  main.addEventListener("click", e => {
    const li = e.target.closest?.("#secResults li[data-account]");
    if (li) setPicked({ account: li.dataset.account, name: li.dataset.name });
  });
  main.addEventListener("dblclick", e => {
    const li = e.target.closest?.("#secResults li[data-account]");
    if (li) { setPicked({ account: li.dataset.account, name: li.dataset.name }); $("secAdd").click(); }
  });
  main.addEventListener("keydown", e => {
    if (e.target.id !== "secSearch") return;
    const items = [...document.querySelectorAll("#secResults li[data-account]")];
    const cur = items.findIndex(li => li.getAttribute("aria-selected") === "true");
    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && items.length) {
      e.preventDefault();
      const next = items[(cur + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length];
      setPicked({ account: next.dataset.account, name: next.dataset.name }); next.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (picked) $("secAdd").click();
      else if (items.length === 1) { setPicked({ account: items[0].dataset.account, name: items[0].dataset.name }); }
    }
  });

  main.addEventListener("click", async e => {
    const b = e.target.closest("button[data-sec]");
    if (!b || !R || b.disabled) return;
    const sec = b.dataset.sec;
    if (sec === "open") {
      picked = null; setPicked(null);
      $("secSearch").value = ""; $("secResults").innerHTML = `<li class="ed-hint">Type at least 2 characters.</li>`; $("secDlgStatus").textContent = "";
      $("secDialog").showModal(); $("secSearch").focus();
      return;
    }
    if (sec === "cancel") return $("secDialog").close();
    if (sec === "remove") {
      const account = b.closest("tr").dataset.member;
      setRole(account, null);
      return saveRoles(`Removed ${account}.`);
    }
    if (sec === "add") {
      if (!picked) return;
      const role = document.querySelector('#secForm input[name="secRole"]:checked').value;
      const st = $("secDlgStatus");
      const existing = members().find(m => m.account.toLowerCase() === picked.account.toLowerCase());
      if (existing?.role === role) { st.textContent = `${picked.account} is already ${ROLE_INFO[role][0]}.`; st.className = "ed-status warn"; return; }
      b.disabled = true; b.textContent = "Adding…";
      const who = picked;
      setRole(existing?.account ?? who.account, role);       // adding someone who's already listed changes their role
      const ok = await saveRoles(`Added ${who.name === who.account ? who.account : `${who.name} (${who.account})`} to ${ROLE_INFO[role][0]}.`);
      if (ok !== true) {
        // Keep the dialog open so the choice isn't lost.
        $("secDialog").showModal(); $("secSearch").value = who.account; setPicked(who);
        $("secDlgStatus").textContent = ok; $("secDlgStatus").className = "ed-status bad";
      }
    }
  });

  addEventListener("beforeunload", e => { if (E && JSON.stringify(E.d) !== E.initial) { e.preventDefault(); e.returnValue = ""; } });

  start();
})();
