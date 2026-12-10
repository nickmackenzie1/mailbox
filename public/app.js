// Mailbox web UI — plain JS, no build step.
const $ = (s, el = document) => el.querySelector(s);
const view = $("#view");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

async function api(path, opts = {}) {
  const res = await fetch("/api" + path, {
    method: opts.method || (opts.body !== undefined ? "POST" : "GET"),
    headers: opts.raw ? {} : { "Content-Type": "application/json" },
    body: opts.raw ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || res.statusText);
  return json;
}

function toast(msg, err = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "toast" + (err ? " err" : "");
  t.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (t.hidden = true), err ? 5000 : 2200);
}
async function act(fn, ok) {
  try {
    await fn();
    if (ok) toast(ok);
    render();
  } catch (e) {
    toast(e.message, true);
  }
}

// ── Dates
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const parseDay = (iso) => { const [y, m, d] = iso.split("-").map(Number); return new Date(y, m - 1, d); };
const todayIso = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
function niceDate(iso) {
  if (!iso) return "no date";
  const d = parseDay(iso);
  const diff = Math.round((d - parseDay(todayIso())) / 86400000);
  const base = `${DAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${d.getDate()}`;
  return diff === 0 ? `Today · ${base}` : diff === 1 ? `Tomorrow · ${base}` : base;
}
function niceTime(t) {
  if (!t) return "";
  let [h, m] = t.split(":").map(Number);
  const ap = h >= 12 ? "pm" : "am";
  h = h % 12 || 12;
  return m ? `${h}:${String(m).padStart(2, "0")}${ap}` : `${h}${ap}`;
}
const when = (i) => `${niceDate(i.date)}${i.start_time ? " · " + niceTime(i.start_time) + (i.end_time ? "–" + niceTime(i.end_time) : "") : ""}${i.end_date && i.end_date !== i.date ? " → " + niceDate(i.end_date) : ""}`;
const PREFIX = { deadline: "Due: ", form: "Form due: ", payment: "Pay: ", bring: "Bring: " };
const title = (i) => `${i.kid ? i.kid + ": " : ""}${PREFIX[i.kind] || ""}${i.title}`;

// ── Tabs
let tab = location.hash.slice(1) || "review";
let mailFilter = "relevant";
document.querySelectorAll(".tabs button").forEach((b) =>
  b.addEventListener("click", () => { tab = b.dataset.tab; location.hash = tab; render(); }),
);

async function render() {
  document.querySelectorAll(".tabs button").forEach((b) => b.classList.toggle("on", b.dataset.tab === tab));
  refreshStatus();
  try {
    if (tab === "review") await renderReview();
    else if (tab === "upcoming") await renderUpcoming();
    else if (tab === "inbox") await renderInbox();
    else await renderSetup();
  } catch (e) {
    view.innerHTML = `<div class="empty"><strong>Couldn't load that</strong>${esc(e.message)}</div>`;
  }
}

let status = null;
async function refreshStatus() {
  try {
    status = await api("/status");
    const dot = (ok, warn, label) => `<span class="dot ${ok ? "ok" : warn ? "warn" : "bad"}" title="${esc(label)}"></span>`;
    $("#health").innerHTML =
      dot(!!status.inbox && !status.lastError, false, status.lastError ? "Inbox: " + status.lastError : status.inbox ? "Inbox OK" : "Inbox not set up") +
      dot(status.local.up, !!status.claude, status.local.up ? "Box AI up" : "Box AI unreachable") +
      dot(!!status.calendar, false, status.calendar ? "Calendar OK" : "Calendar not set up") +
      dot(status.sms, false, status.sms ? "Texts OK" : "Texts not set up");
    const b = $("#reviewCount");
    b.hidden = !status.counts.review;
    b.textContent = status.counts.review;
  } catch { /* offline */ }
}

// ── Check (review)
async function renderReview() {
  const items = await api("/items?view=review");
  if (!items.length) {
    view.innerHTML = `<div class="empty"><strong>Nothing to check</strong>Everything Mailbox was sure about is already on the calendar.</div>`;
    return;
  }
  view.innerHTML = `<h2 class="section-title">Not sure about these</h2>` + items.map((i) => `
    <div class="card">
      <h3>${esc(title(i))}</h3>
      <div class="meta"><b>${esc(when(i))}</b>${i.location ? " · " + esc(i.location) : ""}${i.amount ? " · " + esc(i.amount) : ""}</div>
      ${i.notes ? `<p class="summary">${esc(i.notes)}</p>` : ""}
      ${i.review_reason ? `<div class="why">${esc(i.review_reason)}</div>` : ""}
      <div class="from">From ${esc(i.from_name || i.from_addr)} — “${esc(i.subject)}”</div>
      <div class="row">
        <button class="btn primary" data-a="approve" data-id="${i.id}" ${i.date ? "" : "disabled"}>${i.replaces_item_id ? "Move it" : "Add to calendar"}</button>
        <button class="btn" data-a="edit" data-id="${i.id}">Fix</button>
        <button class="btn ghost" data-a="reject" data-id="${i.id}">Skip</button>
      </div>
    </div>`).join("");
  bindItemButtons(items);
}

function bindItemButtons(items) {
  view.querySelectorAll("[data-a]").forEach((b) => b.addEventListener("click", (ev) => {
    ev.stopPropagation();
    const id = b.dataset.id;
    if (b.dataset.a === "approve") act(() => api(`/items/${id}/approve`, { body: {} }), "On the calendar");
    if (b.dataset.a === "reject") act(() => api(`/items/${id}/reject`, { body: {} }), "Skipped");
    if (b.dataset.a === "edit") editItem(items.find((x) => String(x.id) === id));
  }));
}

function editItem(i) {
  const body = $("#dlgBody");
  body.innerHTML = `
    <h2>Fix it</h2>
    <label>What</label><input type="text" name="title" value="${esc(i.title)}">
    <div class="two">
      <div><label>Kid</label><input type="text" name="kid" value="${esc(i.kid)}"></div>
      <div><label>Type</label><select name="kind">${["event", "deadline", "form", "payment", "bring", "info"].map((k) => `<option ${k === i.kind ? "selected" : ""}>${k}</option>`).join("")}</select></div>
    </div>
    <div class="two">
      <div><label>Date</label><input type="date" name="date" value="${esc(i.date)}"></div>
      <div><label>Ends (multi-day)</label><input type="date" name="end_date" value="${esc(i.end_date)}"></div>
    </div>
    <div class="two">
      <div><label>Start (blank = all day)</label><input type="time" name="start_time" value="${esc(i.start_time)}"></div>
      <div><label>End</label><input type="time" name="end_time" value="${esc(i.end_time)}"></div>
    </div>
    <label>Where</label><input type="text" name="location" value="${esc(i.location)}">
    <label>Notes</label><textarea name="notes">${esc(i.notes)}</textarea>
    <div class="row center">
      <button class="btn ghost" value="cancel">Cancel</button>
      <button class="btn primary" value="save">Save</button>
    </div>`;
  const dlg = $("#dlg");
  dlg.onclose = () => {
    if (dlg.returnValue !== "save") return;
    const data = Object.fromEntries(new FormData(body));
    act(async () => {
      await api(`/items/${i.id}`, { method: "PATCH", body: data });
      if (i.status === "pending" && data.date && confirm("Add it to the calendar now?")) await api(`/items/${i.id}/approve`, { body: {} });
    }, "Saved");
  };
  dlg.returnValue = "";
  dlg.showModal();
}

// ── Coming up
async function renderUpcoming() {
  const items = await api("/items?view=upcoming");
  if (!items.length) {
    view.innerHTML = `<div class="empty"><strong>Nothing coming up</strong>Events Mailbox puts on the calendar show up here too.</div>`;
    return;
  }
  const days = new Map();
  const today = todayIso();
  for (const i of items) {
    const key = i.date < today ? today : i.date;
    if (!days.has(key)) days.set(key, []);
    days.get(key).push(i);
  }
  view.innerHTML = `<div class="card">` + [...days.entries()].map(([d, list]) => {
    const dt = parseDay(d);
    return `<div class="day ${d === today ? "today" : ""}">
      <div class="d"><div class="w">${DAYS[dt.getDay()]}</div><div class="n">${dt.getDate()}</div><div class="mo">${MONTHS[dt.getMonth()]}</div></div>
      <div>${list.map((i) => `<div class="ev" data-id="${i.id}">
        <div class="t">${i.start_time ? `<span class="time">${niceTime(i.start_time)}</span>` : ""}${esc(title(i))}</div>
        <div class="s">${[i.location, i.amount, i.notes].filter(Boolean).map(esc).join(" · ")}</div>
      </div>`).join("")}</div>
    </div>`;
  }).join("") + `</div>`;
  view.querySelectorAll(".ev").forEach((el) => el.addEventListener("click", () => {
    const i = items.find((x) => String(x.id) === el.dataset.id);
    const body = $("#dlgBody");
    body.innerHTML = `<h2>${esc(title(i))}</h2>
      <p class="meta" style="text-align:center"><b>${esc(when(i))}</b>${i.location ? "<br>" + esc(i.location) : ""}</p>
      ${i.notes ? `<p class="summary">${esc(i.notes)}</p>` : ""}
      <div class="from">From ${esc(i.from_name || i.from_addr)} — “${esc(i.subject)}”</div>
      <div class="row center">
        <button class="btn" value="edit">Fix</button>
        <button class="btn ghost" value="remove">Take off calendar</button>
        <button class="btn primary" value="close">Done</button>
      </div>`;
    const dlg = $("#dlg");
    dlg.onclose = () => {
      if (dlg.returnValue === "edit") editItem(i);
      if (dlg.returnValue === "remove") act(() => api(`/items/${i.id}/reject`, { body: {} }), "Removed");
    };
    dlg.returnValue = "";
    dlg.showModal();
  }));
}

// ── Mail
async function renderInbox() {
  const emails = await api("/emails?show=" + mailFilter);
  const filters = [["relevant", "Kids stuff"], ["problems", "Stuck"], ["ignored", "Ignored"], ["all", "Everything"]];
  view.innerHTML = `
    <div class="filters">${filters.map(([k, l]) => `<button class="btn ${k === mailFilter ? "on" : "ghost"}" data-f="${k}">${l}</button>`).join("")}</div>
    <div class="drop" id="drop">Drop a saved email (.eml) here to try it · <u>or pick one</u><input type="file" accept=".eml,message/rfc822" hidden id="file"></div>
    ${emails.length ? emails.map(mailCard).join("") : `<div class="empty"><strong>No mail yet</strong>Forward a school email to the Mailbox address and it'll show up here within a couple of minutes.</div>`}`;

  view.querySelectorAll("[data-f]").forEach((b) => b.addEventListener("click", () => { mailFilter = b.dataset.f; render(); }));
  const drop = $("#drop"), file = $("#file");
  const send = (f) => act(async () => { toast("Reading…"); await api("/emails/upload", { body: null, raw: await f.arrayBuffer() }); }, "Done");
  drop.addEventListener("click", () => file.click());
  file.addEventListener("change", () => file.files[0] && send(file.files[0]));
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (e) => { e.preventDefault(); drop.classList.remove("over"); e.dataTransfer.files[0] && send(e.dataTransfer.files[0]); });
  view.querySelectorAll(".mail").forEach((el) => el.addEventListener("click", () => openMail(el.dataset.id)));
}

const STATUS_LABEL = { added: "ON CAL", pending: "CHECK", rejected: "SKIPPED", duplicate: "SAME", info: "INFO" };
function mailCard(e) {
  const d = new Date(e.received_at);
  const stuck = e.status === "error" ? `<div class="why">Problem: ${esc(e.error)}</div>` : e.status === "waiting" ? `<div class="why">Waiting for the box to come back</div>` : "";
  return `<div class="card mail" data-id="${e.id}">
    <div>${e.urgency && e.urgency !== "none" ? `<span class="chip ${e.urgency}">${e.urgency}</span>` : ""}${e.category ? `<span class="chip">${esc(e.category)}</span>` : ""}${(e.kids || []).map((k) => `<span class="chip">${esc(k)}</span>`).join("")}</div>
    <h3 style="margin-top:8px">${esc(e.subject)}</h3>
    <div class="meta">${esc(e.from_name || e.from_addr)} · ${DAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${d.getDate()}${e.engine ? ` · read by ${esc(e.engine)}` : ""}</div>
    ${e.summary ? `<p class="summary">${esc(e.summary)}</p>` : ""}
    ${stuck}
    ${e.items.length ? `<div class="items">${e.items.map((i) => `<div class="it"><span class="st ${i.status}">${i.status === "duplicate" && (i.review_reason || "").startsWith("Replaced") ? "MOVED" : STATUS_LABEL[i.status] || i.status}</span>${esc(title(i))}${i.date ? " — " + esc(when(i)) : ""}</div>`).join("")}</div>` : ""}
  </div>`;
}

async function openMail(id) {
  const e = await api("/emails/" + id);
  const body = $("#dlgBody");
  const atts = (e.attachments || []).map((a) => `${esc(a.filename)}${a.used ? "" : " (skipped)"}${a.note ? " — " + esc(a.note) : ""}`).join("<br>");
  body.innerHTML = `<h2>${esc(e.subject)}</h2>
    <p class="meta" style="text-align:center">${esc(e.from_name || "")} &lt;${esc(e.from_addr)}&gt;<br>${esc(e.engine ? `Read by ${e.engine}${e.engine_note ? " — " + e.engine_note : ""}` : "")}</p>
    ${e.summary ? `<p class="summary">${esc(e.summary)}</p>` : ""}
    ${atts ? `<label>Attachments</label><div class="meta">${atts}</div>` : ""}
    <label>Email</label><pre class="body">${esc(e.body_text)}</pre>
    <div class="row center">
      <button class="btn" value="local">Read again on the box</button>
      <button class="btn" value="claude">Read again with Claude</button>
      <button class="btn primary" value="close">Close</button>
    </div>
    <p class="hint" style="text-align:center">Reading again takes its events off the calendar first, then redoes them.</p>`;
  const dlg = $("#dlg");
  dlg.onclose = () => {
    const v = dlg.returnValue;
    if (v === "local" || v === "claude") act(async () => { toast("Reading…"); await api(`/emails/${id}/reprocess`, { body: { engine: v } }); }, "Done");
  };
  dlg.returnValue = "";
  dlg.showModal();
}

// ── Setup
async function renderSetup() {
  const [s, kids, people, settings, texts] = await Promise.all([api("/status"), api("/kids"), api("/recipients"), api("/settings"), api("/messages")]);
  const v = (ok, text, off = "not set up") => `<div class="v ${ok ? "ok" : "off"}">${esc(ok ? text : off)}</div>`;
  view.innerHTML = `
    ${s.dryRun ? `<div class="card" style="text-align:center;color:var(--accent)">Dry run is on — nothing goes on the calendar and no texts are sent.</div>` : ""}
    <h2 class="section-title">Connections</h2>
    <div class="status-grid">
      <div class="stat"><div class="k">Inbox</div>${s.lastError ? `<div class="v bad">${esc(s.lastError)}</div>` : v(s.inbox, s.inbox)}</div>
      <div class="stat"><div class="k">Calendar</div>${v(s.calendar, `iCloud · “${s.calendar}”`)}</div>
      <div class="stat"><div class="k">Box AI</div><div class="v ${s.local.up ? "ok" : "bad"}">${s.local.up ? "up" : "unreachable"}<br><span class="meta">${esc(s.local.model.replace("hf.co/", ""))}</span></div></div>
      <div class="stat"><div class="k">Claude</div>${v(s.claude, s.claude)}</div>
      <div class="stat"><div class="k">Texts</div>${v(s.sms, "Twilio ready")}</div>
      <div class="stat"><div class="k">This month</div><div class="v">${s.counts.thisMonthLocal} on the box · ${s.counts.thisMonthClaude} by Claude</div></div>
    </div>
    <div class="row center"><button class="btn" id="checkNow">Check mail now</button><button class="btn" id="cals">Find my calendars</button></div>

    <h2 class="section-title">Kids</h2>
    <div class="card">
      ${kids.map((k) => `<div class="list-row"><div><b>${esc(k.name)}</b><div class="meta">${esc(k.details || "")}</div></div><div class="row" style="margin:0"><button class="btn ghost" data-ek="${k.id}">Edit</button><button class="btn ghost" data-dk="${k.id}">Remove</button></div></div>`).join("") || `<p class="meta" style="text-align:center">Add each kid so emails get matched to the right one.</p>`}
      <div class="row center"><button class="btn primary" id="addKid">Add a kid</button></div>
    </div>

    <h2 class="section-title">Who gets texts</h2>
    <div class="card">
      ${people.map((p) => `<div class="list-row"><div><b>${esc(p.name)}</b><div class="meta">${esc(p.phone)} · ${[p.alerts ? "alerts" : "", p.digests ? "digests" : ""].filter(Boolean).join(" + ") || "nothing"}</div></div><button class="btn ghost" data-dp="${p.id}">Remove</button></div>`).join("") || `<p class="meta" style="text-align:center">Nobody yet.</p>`}
      <div class="row center"><button class="btn primary" id="addPerson">Add a phone</button><button class="btn" id="testText">Send a test text</button></div>
    </div>

    <h2 class="section-title">How it works</h2>
    <form class="card" id="settings">
      <label>Who reads the emails</label>
      <select name="ai_mode">
        <option value="hybrid" ${settings.ai_mode === "hybrid" ? "selected" : ""}>The box first, Claude for flyers / unsure / box down</option>
        <option value="local" ${settings.ai_mode === "local" ? "selected" : ""}>Only the box (waits if it's off)</option>
        <option value="claude" ${settings.ai_mode === "claude" ? "selected" : ""}>Only Claude</option>
      </select>
      <div class="two">
        <div><label>Wait for the box (minutes)</label><input type="number" min="0" name="local_wait_minutes" value="${esc(settings.local_wait_minutes)}"></div>
        <div><label>Auto-add when this sure (0–1)</label><input type="number" min="0" max="1" step="0.05" name="auto_add_confidence" value="${esc(settings.auto_add_confidence)}"></div>
      </div>
      <label class="check"><input type="checkbox" name="alerts_on" ${settings.alerts_on === "1" ? "checked" : ""}> Text right away when something's due soon</label>
      <div class="two">
        <div><label>Quiet from</label><input type="time" name="quiet_start" value="${esc(settings.quiet_start)}"></div>
        <div><label>Until</label><input type="time" name="quiet_end" value="${esc(settings.quiet_end)}"></div>
      </div>
      <label class="check"><input type="checkbox" name="daily_digest_on" ${settings.daily_digest_on === "1" ? "checked" : ""}> Evening text about tomorrow</label>
      <label>At</label><input type="time" name="daily_digest_time" value="${esc(settings.daily_digest_time)}">
      <label class="check"><input type="checkbox" name="weekly_digest_on" ${settings.weekly_digest_on === "1" ? "checked" : ""}> Week-ahead text</label>
      <div class="two">
        <div><label>On</label><select name="weekly_digest_day">${["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"].map((d, n) => `<option value="${n + 1}" ${String(n + 1) === settings.weekly_digest_day ? "selected" : ""}>${d}</option>`).join("")}</select></div>
        <div><label>At</label><input type="time" name="weekly_digest_time" value="${esc(settings.weekly_digest_time)}"></div>
      </div>
      <div class="row center"><button class="btn" type="button" id="preview">Preview digests</button><button class="btn primary">Save</button></div>
    </form>

    <h2 class="section-title">Recent texts</h2>
    <div class="card texts">${texts.slice(0, 15).map((m) => `<div class="msg"><span class="chip">${esc(m.kind)}</span><span class="chip">${esc(m.status)}</span>\n${esc(m.body)}${m.error ? `\n<span style="color:var(--bad)">${esc(m.error)}</span>` : ""}</div>`).join("") || `<p class="meta" style="text-align:center">None yet.</p>`}</div>`;

  $("#checkNow").onclick = () => act(() => api("/check-now", { body: {} }), "Checked");
  $("#cals").onclick = async () => {
    try { toast("Calendars: " + (await api("/calendars")).join(", ")); } catch (e) { toast(e.message, true); }
  };
  $("#addKid").onclick = () => kidDialog({});
  view.querySelectorAll("[data-ek]").forEach((b) => (b.onclick = () => kidDialog(kids.find((k) => String(k.id) === b.dataset.ek))));
  view.querySelectorAll("[data-dk]").forEach((b) => (b.onclick = () => confirm("Remove this kid?") && act(() => api("/kids/" + b.dataset.dk, { method: "DELETE" }))));
  view.querySelectorAll("[data-dp]").forEach((b) => (b.onclick = () => confirm("Stop texting this number?") && act(() => api("/recipients/" + b.dataset.dp, { method: "DELETE" }))));
  $("#addPerson").onclick = personDialog;
  $("#testText").onclick = () => act(() => api("/messages/test", { body: {} }), "Test sent");
  $("#preview").onclick = async () => {
    const p = await api("/digest-preview");
    const body = $("#dlgBody");
    body.innerHTML = `<h2>Digests</h2><label>Evening (tomorrow)</label><pre class="body">${esc(p.daily || "(nothing tomorrow — no text)")}</pre><label>Week ahead</label><pre class="body">${esc(p.weekly || "(nothing this week — no text)")}</pre><div class="row center"><button class="btn primary">Close</button></div>`;
    $("#dlg").onclose = null;
    $("#dlg").showModal();
  };
  $("#settings").onsubmit = (ev) => {
    ev.preventDefault();
    const f = new FormData(ev.target);
    const data = Object.fromEntries(f);
    for (const k of ["alerts_on", "daily_digest_on", "weekly_digest_on"]) data[k] = f.has(k) ? "1" : "0";
    act(() => api("/settings", { method: "PUT", body: data }), "Saved");
  };
}

function kidDialog(k) {
  const body = $("#dlgBody");
  body.innerHTML = `<h2>${k.id ? "Edit" : "Add a kid"}</h2>
    <label>First name</label><input type="text" name="name" value="${esc(k.name)}" required>
    <label>Anything that shows up in their emails</label>
    <textarea name="details" placeholder="Grade 1 at Amherstview PS, Ms. Smith's class · U6 soccer (Blue) · Saturday swim at the Y">${esc(k.details)}</textarea>
    <p class="hint">School, grade, teacher, teams, programs, daycare room. This is what lets Mailbox tell whose email it is. Skip birthdays and health info.</p>
    <div class="row center"><button class="btn ghost" value="cancel">Cancel</button><button class="btn primary" value="save">Save</button></div>`;
  const dlg = $("#dlg");
  dlg.onclose = () => dlg.returnValue === "save" && act(() => api("/kids", { body: { id: k.id, ...Object.fromEntries(new FormData(body)) } }), "Saved");
  dlg.returnValue = "";
  dlg.showModal();
}

function personDialog() {
  const body = $("#dlgBody");
  body.innerHTML = `<h2>Add a phone</h2>
    <label>Name</label><input type="text" name="name" required>
    <label>Mobile number</label><input type="tel" name="phone" placeholder="613-555-0123" required>
    <label class="check"><input type="checkbox" name="alerts" checked> Right-away alerts</label>
    <label class="check"><input type="checkbox" name="digests" checked> Evening and week-ahead digests</label>
    <div class="row center"><button class="btn ghost" value="cancel">Cancel</button><button class="btn primary" value="save">Save</button></div>`;
  const dlg = $("#dlg");
  dlg.onclose = () => {
    if (dlg.returnValue !== "save") return;
    const f = new FormData(body);
    act(() => api("/recipients", { body: { name: f.get("name"), phone: f.get("phone"), alerts: f.has("alerts"), digests: f.has("digests") } }), "Saved");
  };
  dlg.returnValue = "";
  dlg.showModal();
}

render();
setInterval(refreshStatus, 60_000);
