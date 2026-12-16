// Mailbox web UI — plain JS, no build step.
const $ = (s, el = document) => el.querySelector(s);
const view = $("#view");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

async function api(path, opts = {}) {
  const res = await fetch("/api" + path, {
    method: opts.method || (opts.body !== undefined || opts.raw ? "POST" : "GET"),
    headers: { "X-Mailbox": "1", ...(opts.raw ? opts.headers || {} : { "Content-Type": "application/json" }) },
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
  toast.t = setTimeout(() => (t.hidden = true), err ? 5000 : 2400);
}
async function act(fn, ok) {
  try {
    const r = await fn();
    if (typeof ok === "function") ok = ok(r);
    if (ok) toast(ok);
    render();
  } catch (e) {
    toast(e.message, true);
  }
}
function dialog(html, onClose) {
  const body = $("#dlgBody");
  body.innerHTML = html;
  const dlg = $("#dlg");
  dlg.onclose = () => onClose && onClose(dlg.returnValue, body);
  dlg.returnValue = "";
  dlg.showModal();
  return body;
}

// ── Dates
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const parseDay = (iso) => { const [y, m, d] = iso.split("-").map(Number); return new Date(y, m - 1, d); };
const todayIso = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const daysFromToday = (iso) => Math.round((parseDay(iso) - parseDay(todayIso())) / 86400000);
function niceDate(iso) {
  if (!iso) return "no date";
  const d = parseDay(iso);
  const diff = daysFromToday(iso);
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
const when = (i, on) =>
  `${niceDate(on || i.date)}${i.start_time ? " · " + niceTime(i.start_time) + (i.end_time ? "–" + niceTime(i.end_time) : "") : ""}${i.end_date && i.end_date !== i.date ? " → " + niceDate(i.end_date) : ""}${i.repeat_until ? ` · weekly until ${niceDate(i.repeat_until)}` : ""}`;
const PREFIX = { deadline: "Due: ", form: "Form due: ", payment: "Pay: ", bring: "Bring: ", registration: "Registration opens: " };
const title = (i) => `${i.kid ? i.kid + ": " : ""}${i.no_school && !/no school/i.test(i.title) ? "No school: " : PREFIX[i.kind] || ""}${i.title}`;
const TODO_KINDS = ["deadline", "form", "payment", "bring"];

// ── Tabs
let tab = location.hash.slice(1) || "today";
let mailFilter = "relevant";
let people = [];
let renderedTab=null, rendering=false, renderPending=false;
const validTabs=new Set(["today","review","todo","upcoming","inbox","setup","ask","family","activity"]);
function navigate(next){if(!validTabs.has(next)||next===tab)return;tab=next;location.hash=next;render()}
document.querySelectorAll(".tabs button[data-tab]").forEach(b=>b.addEventListener("click",()=>navigate(b.dataset.tab)));
window.addEventListener("hashchange",()=>{const next=location.hash.slice(1)||"today";if(validTabs.has(next)&&next!==tab){tab=next;render()}});
async function render(){
 if(rendering){renderPending=true;return}
 rendering=true;
 const target=tab, changed=renderedTab!==target;
 document.querySelectorAll(".tabs button[data-tab]").forEach(b=>{b.classList.toggle("on",b.dataset.tab===target);b.setAttribute("aria-selected",String(b.dataset.tab===target))});
 view.setAttribute("aria-busy","true");
 document.body.classList.add("page-loading");
 refreshStatus();
 try{
  if(!people.length||target==="setup")people=await api("/recipients");
  if(tab!==target)return;
  const pages={today:renderToday,review:renderReview,todo:renderTodo,upcoming:renderCalendar,ask:renderAsk,family:renderFamily,activity:renderActivity,inbox:renderInbox,setup:renderSetup};
  await (pages[target]||renderToday)();
  if(tab===target){
   renderedTab=target;
   if(changed){window.scrollTo({top:0,behavior:"instant"});view.classList.remove("page-enter");void view.offsetWidth;view.classList.add("page-enter")}
  }
 }catch(e){if(tab===target)view.innerHTML=`<div class="empty"><strong>Couldn't load that</strong>${esc(e.message)}</div>`}
 finally{rendering=false;view.removeAttribute("aria-busy");document.body.classList.remove("page-loading");if(renderPending||tab!==target){renderPending=false;render()}}
}
async function refreshStatus() {
  try {
    const s = await api("/status");
    const dot = (ok, warn, label) => `<span class="dot ${ok ? "ok" : warn ? "warn" : "bad"}" title="${esc(label)}"></span>`;
    $("#health").innerHTML =
      dot(!!s.inbox && !s.lastError, false, s.lastError ? "Inbox: " + s.lastError : s.inbox ? "Inbox OK" : "Inbox not set up") +
      dot(s.local.up, false, s.local.up ? "Box AI up" : "Box AI unreachable") +
      dot(!!s.calendar, false, s.calendar ? "Calendar OK" : "Calendar not set up") +
      dot(s.sms && !s.replyError, false, s.replyError ? "Texts: " + s.replyError : s.sms ? "Texts OK" : "Texts not set up");
    for (const [id, n] of [["#reviewCount", s.counts.review], ["#todoCount", s.counts.todo]]) {
      $(id).hidden = !n;
      $(id).textContent = n;
    }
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
      <div class="from">From ${esc(i.from_name || i.from_addr)} — “${esc(i.subject)}” · #${i.id}</div>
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
    const it = items.find((x) => String(x.id) === id);
    if (b.dataset.a === "approve") act(() => api(`/items/${id}/approve`, { body: {} }), "On the calendar");
    if (b.dataset.a === "reject") act(() => api(`/items/${id}/reject`, { body: {} }), "Skipped");
    if (b.dataset.a === "edit") editItem(it);
    if (b.dataset.a === "done") act(() => api(`/items/${id}/done`, { body: { done: !it.done_at } }), it.done_at ? "Back on the list" : "Done");
  }));
}

function editItem(i) {
  dialog(`
    <h2>Fix it</h2>
    <label>What</label><input type="text" name="title" value="${esc(i.title)}">
    <div class="two">
      <div><label>Kid</label><input type="text" name="kid" value="${esc(i.kid)}"></div>
      <div><label>Type</label><select name="kind">${["event", "deadline", "form", "payment", "bring", "registration", "info"].map((k) => `<option ${k === i.kind ? "selected" : ""}>${k}</option>`).join("")}</select></div>
    </div>
    <div class="two">
      <div><label>Date</label><input type="date" name="date" value="${esc(i.date)}"></div>
      <div><label>Ends (multi-day)</label><input type="date" name="end_date" value="${esc(i.end_date)}"></div>
    </div>
    <div class="two">
      <div><label>Start (blank = all day)</label><input type="time" name="start_time" value="${esc(i.start_time)}"></div>
      <div><label>End</label><input type="time" name="end_time" value="${esc(i.end_time)}"></div>
    </div>
    <label>Repeats weekly until (blank = once)</label><input type="date" name="repeat_until" value="${esc(i.repeat_until)}">
    <label class="check"><input type="checkbox" name="no_school" ${i.no_school ? "checked" : ""}> No school that day</label>
    <label>Where</label><input type="text" name="location" value="${esc(i.location)}">
    <label>Notes</label><textarea name="notes">${esc(i.notes)}</textarea>
    <p class="hint">Changing the kid teaches Mailbox that this sender is about them.</p>
    <div class="row center">
      <button class="btn ghost" value="cancel">Cancel</button>
      <button class="btn primary" value="save">Save</button>
    </div>`, (v, body) => {
    if (v !== "save") return;
    const f = new FormData(body);
    const data = Object.fromEntries(f);
    data.no_school = f.has("no_school");
    act(async () => {
      await api(`/items/${i.id}`, { method: "PATCH", body: data });
      if (i.status === "pending" && data.date && confirm("Add it to the calendar now?")) await api(`/items/${i.id}/approve`, { body: {} });
    }, "Saved");
  });
}

// ── To do
function dueClass(iso) {
  if (!iso) return "";
  const d = daysFromToday(iso);
  return d < 0 ? "due-over" : d <= 2 ? "due-soon" : "";
}
async function renderTodo() {
  const { open, done } = await api("/todos");
  const row = (i) => `
    <div class="todo ${i.done_at ? "done" : ""}">
      <button class="tick ${i.done_at ? "on" : ""}" data-a="done" data-id="${i.id}" aria-label="Done">${i.done_at ? "✓" : ""}</button>
      <div data-a="edit" data-id="${i.id}" style="cursor:pointer">
        <div class="t">${esc(title(i))}${i.amount ? ` <span class="meta">${esc(i.amount)}</span>` : ""}</div>
        <div class="s ${i.done_at ? "" : dueClass(i.date)}">${i.done_at ? `Done${i.done_by ? " by " + esc(i.done_by) : ""}` : i.date ? (daysFromToday(i.date) < 0 ? "Overdue · " : "") + esc(niceDate(i.date)) : "No date"}${i.status === "pending" ? " · not on calendar yet" : ""} · #${i.id}</div>
        ${i.notes && !i.done_at ? `<div class="s">${esc(i.notes)}</div>` : ""}
      </div>
    </div>`;
  const soon = open.filter((i) => i.date && daysFromToday(i.date) <= 7);
  const later = open.filter((i) => !i.date || daysFromToday(i.date) > 7);
  view.innerHTML =
    (open.length ? "" : `<div class="empty"><strong>All done</strong>Forms, payments and things to bring show up here with a checkbox.</div>`) +
    (soon.length ? `<h2 class="section-title">This week</h2><div class="card">${soon.map(row).join("")}</div>` : "") +
    (later.length ? `<h2 class="section-title">Later</h2><div class="card">${later.map(row).join("")}</div>` : "") +
    (done.length ? `<h2 class="section-title">Done lately</h2><div class="card">${done.map(row).join("")}</div>` : "") +
    `<p class="cmds">Or text the Mailbox number: DONE 12</p>`;
  bindItemButtons([...open, ...done]);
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
    if (!days.has(i.on)) days.set(i.on, []);
    days.get(i.on).push(i);
  }
  view.innerHTML = `<div class="card">` + [...days.entries()].map(([d, list]) => {
    const dt = parseDay(d);
    return `<div class="day ${d === today ? "today" : ""}">
      <div class="d"><div class="w">${DAYS[dt.getDay()]}</div><div class="n">${dt.getDate()}</div><div class="mo">${MONTHS[dt.getMonth()]}</div></div>
      <div>${list.map((i, n) => `<div class="ev ${i.no_school ? "off" : ""}" data-k="${d}|${n}">
        <div class="t">${i.start_time ? `<span class="time">${niceTime(i.start_time)}</span>` : ""}${esc(title(i))}${i.repeat_until ? " ↻" : ""}${i.done_at ? " ✓" : ""}${i.driver ? `<span class="who">${esc(i.driver)}</span>` : ""}</div>
        <div class="s">${[i.location, i.amount, i.notes].filter(Boolean).map(esc).join(" · ")}</div>
        ${i.conflict ? `<div class="warn">${esc(i.conflict)}</div>` : ""}
      </div>`).join("")}</div>
    </div>`;
  }).join("") + `</div>`;
  view.querySelectorAll(".ev").forEach((el) => el.addEventListener("click", () => {
    const [d, n] = el.dataset.k.split("|");
    openEvent(days.get(d)[Number(n)]);
  }));
}

function openEvent(i) {
  const isTodo = TODO_KINDS.includes(i.kind);
  const timed = !!i.start_time && i.kind === "event";
  const body = dialog(`<h2>${esc(title(i))}</h2>
    <p class="meta" style="text-align:center"><b>${esc(when(i, i.on))}</b>${i.location ? "<br>" + esc(i.location) : ""}</p>
    ${i.notes ? `<p class="summary">${esc(i.notes)}</p>` : ""}
    ${i.conflict ? `<div class="warn" style="text-align:center">${esc(i.conflict)}</div>` : ""}
    ${timed && people.length ? `<label style="text-align:center">Who's taking them?</label>
      <div class="seg">${people.map((p) => `<button type="button" class="btn ${i.driver_id === p.id ? "on" : ""}" data-driver="${p.id}">${esc(p.name)}</button>`).join("")}
      <button type="button" class="btn ${!i.driver_id ? "on" : ""}" data-driver="">Not set</button></div>` : ""}
    <div class="from">From ${esc(i.from_name || i.from_addr)} — “${esc(i.subject)}” · #${i.id}</div>
    <div class="row center">
      ${isTodo ? `<button class="btn primary" value="done">${i.done_at ? "Not done" : "Mark done"}</button>` : ""}
      <button class="btn" value="edit">Fix</button>
      <button class="btn ghost" value="remove">Take off calendar</button>
      ${isTodo ? "" : `<button class="btn primary" value="close">Done</button>`}
    </div>`, (v) => {
    if (v === "edit") editItem(i);
    if (v === "remove") act(() => api(`/items/${i.id}/reject`, { body: {} }), "Removed");
    if (v === "done") act(() => api(`/items/${i.id}/done`, { body: { done: !i.done_at } }), i.done_at ? "Back on the list" : "Done");
  });
  body.querySelectorAll("[data-driver]").forEach((b) => (b.onclick = () => {
    $("#dlg").close();
    act(() => api(`/items/${i.id}/driver`, { body: { recipient_id: b.dataset.driver || null } }), (r) => (r.conflict ? `Heads up: ${r.conflict}` : "Saved"));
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
  const send = (f) => act(async () => { toast("Reading…"); await api("/emails/upload", { raw: await f.arrayBuffer() }); }, "Done");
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
    ${e.items.length ? `<div class="items">${e.items.map((i) => `<div class="it"><span class="st ${i.status}">${i.status === "duplicate" && (i.review_reason || "").startsWith("Replaced") ? "MOVED" : i.done_at ? "DONE" : STATUS_LABEL[i.status] || i.status}</span>${esc(title(i))}${i.date ? " — " + esc(when(i)) : ""}</div>`).join("")}</div>` : ""}
  </div>`;
}

async function openMail(id) {
  const [e, kids] = await Promise.all([api("/emails/" + id), api("/kids")]);
  const atts = (e.attachments || []).map((a) => `${esc(a.filename)}${a.used ? "" : " (skipped)"}${a.note ? " — " + esc(a.note) : ""}`).join("<br>");
  const domain = e.from_addr ? "@" + e.from_addr.split("@")[1] : "";
  const body = dialog(`<h2>${esc(e.subject)}</h2>
    <p class="meta" style="text-align:center">${esc(e.from_name || "")} &lt;${esc(e.from_addr)}&gt;<br>${esc(e.engine ? `Read by ${e.engine}${e.engine_note ? " — " + e.engine_note : ""}` : "")}</p>
    ${e.summary ? `<p class="summary">${esc(e.summary)}</p>` : ""}
    ${atts ? `<label>Attachments</label><div class="meta">${atts}</div>` : ""}
    <h3>Extracted actions</h3>${e.items.map(i=>`<div class="dashboard-event"><div><strong>${esc(title(i))}</strong><div class="meta">${esc(when(i))} · ${esc(i.status)}</div></div><button type="button" class="btn" data-item="${i.id}">Details</button></div>`).join("") || `<p class="meta">No actions extracted.</p>`}
    <details><summary>Original email</summary><pre class="body">${esc(e.body_text)}</pre></details>
    ${e.from_addr ? `<label>Mail from ${esc(e.from_addr)}</label>
    <div class="seg">
      ${kids.map((k) => `<button type="button" class="btn" data-rule-kid="${esc(k.name)}">Always ${esc(k.name)}</button>`).join("")}
      <button type="button" class="btn" data-rule-trust="${esc(e.from_addr)}">Trust this sender</button>
      <button type="button" class="btn" data-rule-ignore="${esc(e.from_addr)}">Always ignore</button>
      <button type="button" class="btn" data-rule-ignore="${esc(domain)}">Ignore all of ${esc(domain)}</button>
    </div>` : ""}
    <div class="row center">
      <button class="btn" value="local">Read again on the box</button>
      <button class="btn primary" value="close">Close</button>
    </div>
    <p class="hint" style="text-align:center">Reading again takes its events off the calendar first, then redoes them.</p>`, (v) => {
    if (v === "local") act(async () => { toast("Reading…"); await api(`/emails/${id}/reprocess`, { body: { engine: v } }); }, "Done");
  });
  body.querySelectorAll("[data-item]").forEach(b=>b.onclick=()=>{ $("#dlg").close(); openEvent(e.items.find(i=>String(i.id)===b.dataset.item)); });
  body.querySelectorAll("[data-rule-trust]").forEach((b) => (b.onclick = () => {
    $("#dlg").close();
    act(() => api("/rules", { body: { sender: b.dataset.ruleTrust } }), `Mail from ${b.dataset.ruleTrust} is trusted now`);
  }));
  body.querySelectorAll("[data-rule-kid]").forEach((b) => (b.onclick = () => {
    $("#dlg").close();
    act(() => api("/rules", { body: { sender: e.from_addr, kid: b.dataset.ruleKid } }), `Mail from ${e.from_addr} is always about ${b.dataset.ruleKid}`);
  }));
  body.querySelectorAll("[data-rule-ignore]").forEach((b) => (b.onclick = () => {
    $("#dlg").close();
    act(() => api("/rules", { body: { sender: b.dataset.ruleIgnore, ignore: true } }), `Ignoring ${b.dataset.ruleIgnore}`);
  }));
}

// ── Setup
async function renderSetup() {
  const [s, kids, settings, texts, rules, inbound, pool] = await Promise.all([api("/status"), api("/kids"), api("/settings"), api("/messages"), api("/rules"), api("/inbound"), api("/pool")]);
  const poolOn = pool.filter((p) => p.on_calendar);
  const poolDays = ["", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const v = (ok, text, off = "not set up") => `<div class="v ${ok ? "ok" : "off"}">${esc(ok ? text : off)}</div>`;
  const check = (name, label) => `<label class="check"><input type="checkbox" name="${name}" ${settings[name] === "1" ? "checked" : ""}> ${label}</label>`;
  const time = (name, label) => `<div><label>${label}</label><input type="time" name="${name}" value="${esc(settings[name])}"></div>`;
  view.innerHTML = `
    ${s.dryRun ? `<div class="card" style="text-align:center;color:var(--accent)">Dry run is on — nothing goes on the calendar and no texts are sent.</div>` : ""}
    <h2 class="section-title">Connections</h2>
    <div class="status-grid">
      <div class="stat"><div class="k">Inbox</div>${s.lastError ? `<div class="v bad">${esc(s.lastError)}</div>` : v(s.inbox, s.inbox)}</div>
      <div class="stat"><div class="k">Calendar</div>${v(s.calendar, `iCloud · “${s.calendar}”`)}</div>
      <div class="stat"><div class="k">Box AI</div><div class="v ${s.local.up ? "ok" : "bad"}">${s.local.up ? "up" : "unreachable"}<br><span class="meta">${esc(s.local.model.replace("hf.co/", "").split(":").pop())}</span></div></div>
      <div class="stat"><div class="k">Texts</div>${s.replyError ? `<div class="v bad">${esc(s.replyError)}</div>` : v(s.sms, "Twilio ready")}</div>
      <div class="stat"><div class="k">This month</div><div class="v">${s.counts.thisMonthLocal} on the box</div></div>
      <div class="stat"><div class="k">Backup</div>${settings.last_backup_error ? `<div class="v bad">${esc(settings.last_backup_error)}</div>` : `<div class="v ${settings.last_backup_at ? "ok" : "off"}">${settings.last_backup_at ? esc(new Date(settings.last_backup_at).toLocaleString()) : "not yet"}</div>`}</div>
    </div>
    <div class="row center"><button class="btn" id="checkNow">Check mail now</button><button class="btn" id="cals">Find my calendars</button><button class="btn" id="backupNow">Back up now</button></div>

    <h2 class="section-title">Kids</h2>
    <div class="card">
      ${kids.map((k) => `<div class="list-row"><div><b>${esc(k.name)}</b><div class="meta">${esc(k.details || "")}</div></div><div class="row" style="margin:0"><button class="btn ghost" data-ek="${k.id}">Edit</button><button class="btn ghost" data-dk="${k.id}">Remove</button></div></div>`).join("") || `<p class="meta" style="text-align:center">Add each kid so emails get matched to the right one.</p>`}
      <div class="row center"><button class="btn primary" id="addKid">Add a kid</button></div>
    </div>

    <h2 class="section-title">Phone notifications</h2>
    <div class="card"><p class="meta">Enable on each family device. Requires trusted HTTPS and, on iPhone, installation on the home screen.</p><div class="row"><button class="btn primary" id="pushEnable">Enable on this device</button><button class="btn" id="pushTest">Test</button><button class="btn ghost" id="pushDisable">Disable here</button></div><p class="hint" id="pushStatus"></p></div>
    <h2 class="section-title">School news website</h2>
    <div class="card"><p class="meta">Checks recent articles every two hours. New calendar items go to Check.</p>
    <label>Public HTTPS news archive</label><div class="row"><input id="newsUrl" type="url" value="${esc(settings.news_url || "")}" placeholder="https://school.example/news/"><button class="btn primary" id="saveNews">Save</button></div>
    <p class="hint">${esc(settings.news_last_check || "Not checked yet")}${settings.news_error ? " · " + esc(settings.news_error) : ""}</p></div>
    <h2 class="section-title">School calendar</h2>
    <div class="card">
      <p class="meta" style="text-align:center">PA days, holidays and breaks go on the calendar as “No school”, and the morning text tells you. Checked every night, so changes follow.</p>
      <label>The school's Subscribe link</label>
      <div class="row" style="margin-top:4px"><input type="text" id="feedUrl" value="${esc(settings.school_feed_url)}" placeholder="webcal://…/api/v1/feed"><button class="btn primary" id="feedSync">Sync now</button></div>
      <label>Other school events (meetings, webinars)</label>
      <select id="feedOthers"><option value="check" ${settings.school_feed_others === "check" ? "selected" : ""}>Ask me in Check</option><option value="skip" ${settings.school_feed_others === "skip" ? "selected" : ""}>Ignore them</option></select>
      <p class="hint">${settings.last_feed_sync ? `Last checked ${esc(new Date(settings.last_feed_sync).toLocaleString())}` : "Not checked yet."}${settings.last_feed_error ? ` · Last problem: ${esc(settings.last_feed_error)}` : ""}</p>
      <div class="row center"><button class="btn" id="syUpload">Upload .ics or PDF</button><button class="btn ghost" id="ldsb">Built-in LDSB 2026–27</button></div>
      <input type="file" id="syFile" accept=".ics,.pdf,image/*,text/calendar" hidden>
    </div>

    <h2 class="section-title">Pool</h2>
    <div class="card">
      <p class="meta" style="text-align:center">Family drop-in swims from the township's schedule go on their own iCloud calendar, so you can show or hide them on your phones. The page is checked daily, and a new season's schedule is read automatically using local OCR and Ollama.</p>
      ${check("pool_on", "Keep the swim schedule on a calendar")}
      <div class="two">
        <div><label>Calendar</label><input type="text" id="poolCal" value="${esc(settings.pool_calendar)}"></div>
        <div><label>Which swims (comma list)</label><input type="text" id="poolTypes" value="${esc(settings.pool_types)}"></div>
      </div>
      <label>Schedule page</label><input type="text" id="poolPage" value="${esc(settings.pool_page_url)}">
      <p class="hint">${settings.pool_last_check ? `Last checked ${esc(new Date(settings.pool_last_check).toLocaleString())}` : "Not checked yet."}${settings.pool_error ? ` · Last problem: ${esc(settings.pool_error)}` : ""}${pool.length ? ` · ${esc(pool[0].season_start)} to ${esc(pool[0].season_end)}` : ""}</p>
      ${poolOn.length ? `<div class="meta" style="line-height:1.8">${poolOn.map((p) => `<b>${poolDays[p.weekday]}</b> ${niceTime(p.start_time)}–${niceTime(p.end_time)} ${esc(p.type)}${p.note ? ` (${esc(p.note)})` : ""}`).join("<br>")}</div>` : ""}
      <div class="row center"><button class="btn primary" id="poolSync">Read the schedule now</button><button class="btn" id="poolUpload">Upload a schedule picture</button></div>
      <input type="file" id="poolFile" accept="image/*,.pdf" hidden>
    </div>

    <h2 class="section-title">Who gets texts</h2>
    <div class="card">
      ${people.map((p) => `<div class="list-row"><div><b>${esc(p.name)}</b><div class="meta">${esc(p.phone)} · ${[p.alerts ? "alerts" : "", p.digests ? "digests" : ""].filter(Boolean).join(" + ") || "nothing"}${p.caldav_user ? " · checks their calendar" : ""}</div></div><div class="row" style="margin:0"><button class="btn ghost" data-ep="${p.id}">Edit</button><button class="btn ghost" data-dp="${p.id}">Remove</button></div></div>`).join("") || `<p class="meta" style="text-align:center">Nobody yet.</p>`}
      <div class="row center"><button class="btn primary" id="addPerson">Add a phone</button><button class="btn" id="testText">Send a test text</button></div>
    </div>

    <h2 class="section-title">Texting back</h2>
    <div class="card">
      ${check("replies_on", "Read replies sent to the Mailbox number")}
      <p class="cmds">DONE 12 · ADD 14 · SKIP 14 · ME 9 · TODO · or ask “what's on Thursday?”</p>
      <label>Try one (answers as ${esc(people[0]?.name || "the first person")}, nothing is texted)</label>
      <div class="row" style="margin-top:4px"><input type="text" id="tryText" placeholder="what does Alex need tomorrow?"><button class="btn" id="tryBtn">Try</button></div>
      <pre class="body" id="tryOut" hidden></pre>
    </div>

    <h2 class="section-title">How it works</h2>
    <form class="card" id="settings">
      <label>Who reads the emails</label>
      <select name="ai_mode">
        <option value="local" ${settings.ai_mode === "local" ? "selected" : ""}>Only the box (waits if it's off)</option>
      </select>
      <div class="two">
        <div><label>Wait for the box (minutes)</label><input type="number" min="0" name="local_wait_minutes" value="${esc(settings.local_wait_minutes)}"></div>
        <div><label>Auto-add when this sure (0–1)</label><input type="number" min="0" max="1" step="0.05" name="auto_add_confidence" value="${esc(settings.auto_add_confidence)}"></div>
      </div>
      <label>Mail from a sender you haven't approved before</label>
      <select name="trust_new_senders">
        <option value="check" ${settings.trust_new_senders !== "trust" ? "selected" : ""}>Send to Check, no texts with its wording (safer)</option>
        <option value="trust" ${settings.trust_new_senders === "trust" ? "selected" : ""}>Treat it like any other mail</option>
      </select>
      <p class="hint">Approving anything from a sender trusts them from then on.</p>
      ${check("alerts_on", "Text right away when something's due soon")}
      <div class="two">${time("quiet_start", "Quiet from")}${time("quiet_end", "Until")}</div>
      <div class="two">${time("urgent_from", "Snow days & closures can text from")}<div><label>Registration heads-up (min before)</label><input type="number" min="0" name="registration_lead_minutes" value="${esc(settings.registration_lead_minutes)}"></div></div>
      ${check("morning_text_on", "School-day morning text: what to bring, what's due, no-school days")}
      <div class="two">${time("morning_text_time", "At")}<div></div></div>
      ${check("daily_digest_on", "Evening text about tomorrow, plus anything not done yet")}
      <div class="two">${time("daily_digest_time", "At")}<div></div></div>
      ${check("weekly_digest_on", "Week-ahead text")}
      <div class="two">
        <div><label>On</label><select name="weekly_digest_day">${["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"].map((d, n) => `<option value="${n + 1}" ${String(n + 1) === settings.weekly_digest_day ? "selected" : ""}>${d}</option>`).join("")}</select></div>
        ${time("weekly_digest_time", "At")}
      </div>
      <div class="row center"><button class="btn" type="button" id="preview">Preview texts</button><button class="btn primary">Save</button></div>
    </form>

    <h2 class="section-title">Senders</h2>
    <div class="card">
      ${rules.map((r) => `<div class="list-row"><div><b>${esc(r.sender)}</b><div class="meta">${r.ignore ? "always ignored" : r.kid ? "trusted · always about " + esc(r.kid) : "trusted"}</div></div><button class="btn ghost" data-dr="${r.id}">Remove</button></div>`).join("") || `<p class="meta" style="text-align:center">None yet. Mailbox learns these when you fix which kid an email was about, or set them from an email in Mail.</p>`}
    </div>

    <h2 class="section-title">Recent texts</h2>
    <div class="card texts">${[
      ...inbound.slice(0, 10).map((m) => ({ at: m.received_at, html: `<span class="chip">reply</span>\n“${esc(m.body)}” → ${esc(m.reply || "(unknown number)")}` })),
      ...texts.slice(0, 15).map((m) => ({ at: m.created_at, html: `<span class="chip">${esc(m.kind)}</span><span class="chip">${esc(m.status)}</span>\n${esc(m.body)}${m.error ? `\n<span style="color:var(--bad)">${esc(m.error)}</span>` : ""}` })),
    ].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 15).map((x) => `<div class="msg">${x.html}</div>`).join("") || `<p class="meta" style="text-align:center">None yet.</p>`}</div>`;

  $("#backupNow").onclick = () => act(() => api("/backup", { body: {} }), (r) => "Saved " + r.file.split("/").pop());
  $("#checkNow").onclick = () => act(() => api("/check-now", { body: {} }), "Checked");
  $("#cals").onclick = async () => { try { toast("Calendars: " + (await api("/calendars")).join(", ")); } catch (e) { toast(e.message, true); } };
  $("#addKid").onclick = () => kidDialog({});
  view.querySelectorAll("[data-ek]").forEach((b) => (b.onclick = () => kidDialog(kids.find((k) => String(k.id) === b.dataset.ek))));
  view.querySelectorAll("[data-dk]").forEach((b) => (b.onclick = () => confirm("Remove this kid?") && act(() => api("/kids/" + b.dataset.dk, { method: "DELETE" }))));
  view.querySelectorAll("[data-dp]").forEach((b) => (b.onclick = () => confirm("Stop texting this number?") && act(() => api("/recipients/" + b.dataset.dp, { method: "DELETE" }))));
  view.querySelectorAll("[data-ep]").forEach((b) => (b.onclick = () => personDialog(people.find((p) => String(p.id) === b.dataset.ep))));
  view.querySelectorAll("[data-dr]").forEach((b) => (b.onclick = () => act(() => api("/rules/" + b.dataset.dr, { method: "DELETE" }), "Removed")));
  $("#addPerson").onclick = () => personDialog({ alerts: 1, digests: 1 });
  $("#testText").onclick = () => act(() => api("/messages/test", { body: {} }), "Test sent");
  const pushReg = async () => {
    if (!window.isSecureContext || !("serviceWorker" in navigator) || !("PushManager" in window)) throw new Error("Open Mailbox over trusted HTTPS; on iPhone add it to your home screen first.");
    await navigator.serviceWorker.register("/sw.js");
    return navigator.serviceWorker.ready;
  };
  $("#pushEnable").onclick = async () => { try {
    if (!("Notification" in window)) throw new Error("Notifications unavailable");
    if (await Notification.requestPermission() !== "granted") throw new Error("Notification permission not granted");
    const reg = await pushReg(), info = await api("/push");
    if (!info.enabled) throw new Error("Set UI_PASSWORD on the server first");
    const key = Uint8Array.from(atob(info.key.replace(/-/g,"+").replace(/_/g,"/").padEnd(Math.ceil(info.key.length/4)*4,"=")), c=>c.charCodeAt(0));
    const sub = await reg.pushManager.getSubscription() || await reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:key});
    await api("/push/subscribe",{body:sub.toJSON()}); toast("Notifications enabled");
  } catch(e) { toast(e.message); } };
  $("#pushDisable").onclick = async () => { try { const sub=await (await pushReg()).pushManager.getSubscription(); if(sub){await api("/push/unsubscribe",{body:{endpoint:sub.endpoint}});await sub.unsubscribe();} toast("Notifications disabled"); } catch(e){toast(e.message);} };
  $("#pushTest").onclick = () => act(()=>api("/push/test",{body:{}}),r=>`Push accepted: ${r.sent}; failed: ${r.failed}`);
  $("#saveNews").onclick = () => act(() => api("/settings", { method: "PUT", body: { news_url: $("#newsUrl").value } }), "Saved school news source");
  $("#feedSync").onclick = () => act(async () => {
    await api("/settings", { method: "PUT", body: { school_feed_url: $("#feedUrl").value, school_feed_others: $("#feedOthers").value } });
    return api("/school-year/sync", { body: {} });
  }, (r) => `School calendar: ${r.added} added, ${r.moved} moved, ${r.toCheck} to check${r.errors?.length ? `, ${r.errors.length} problems` : ""}`);
  const savePool = () => api("/settings", { method: "PUT", body: { pool_calendar: $("#poolCal").value, pool_types: $("#poolTypes").value, pool_page_url: $("#poolPage").value } });
  $("#poolSync").onclick = () => act(async () => { await savePool(); toast("Reading the schedule… about a minute"); return api("/pool/sync", { body: {} }); },
    (r) => `${r.added} family swims on the “${$("#poolCal").value}” calendar (${r.season})`);
  $("#poolUpload").onclick = () => $("#poolFile").click();
  $("#poolFile").onchange = () => {
    const f = $("#poolFile").files[0];
    if (f) act(async () => { await savePool(); toast("Reading the schedule…"); return api("/pool/upload", { raw: await f.arrayBuffer(), headers: { "Content-Type": f.type || "image/jpeg" } }); }, (r) => `${r.added} family swims added (${r.season})`);
  };
  $("[name=pool_on]").onchange = (e) => act(() => api("/settings", { method: "PUT", body: { pool_on: e.target.checked ? "1" : "0" } }), "Saved");
  $("#feedOthers").onchange = (e) => act(() => api("/settings", { method: "PUT", body: { school_feed_others: e.target.value } }), "Saved");
  $("#ldsb").onclick = () => act(() => api("/school-year/ldsb-2026-27", { body: {} }), (r) => `Added ${r.added} school-year dates${r.errors?.length ? ` (${r.errors.length} problems)` : ""}`);
  $("#syUpload").onclick = () => $("#syFile").click();
  $("#syFile").onchange = () => {
    const f = $("#syFile").files[0];
    if (f) act(async () => { toast("Reading the calendar… this can take a minute"); return api("/school-year/upload", { raw: await f.arrayBuffer(), headers: { "Content-Type": f.type || (f.name.endsWith(".ics") ? "text/calendar" : "application/pdf"), "X-Filename": f.name } }); }, (r) => r.added !== undefined && r.toCheck !== undefined ? `School calendar: ${r.added} added, ${r.toCheck} to check` : "Done — check the Check tab for anything it wasn't sure of");
  };
  $("#tryBtn").onclick = async () => {
    const out = $("#tryOut");
    out.hidden = false;
    out.textContent = "…";
    try { out.textContent = (await api("/try-reply", { body: { text: $("#tryText").value } })).reply; } catch (e) { out.textContent = e.message; }
  };
  $("#preview").onclick = async () => {
    const p = await api("/digest-preview");
    dialog(`<h2>Texts</h2>
      <label>Morning (today)</label><pre class="body">${esc(p.morning || "(nothing today — no text)")}</pre>
      <label>Evening (tomorrow)</label><pre class="body">${esc(p.daily || "(nothing tomorrow — no text)")}</pre>
      <label>Week ahead</label><pre class="body">${esc(p.weekly || "(nothing this week — no text)")}</pre>
      <div class="row center"><button class="btn primary">Close</button></div>`);
  };
  $("#settings").onsubmit = (ev) => {
    ev.preventDefault();
    const f = new FormData(ev.target);
    const data = Object.fromEntries(f);
    for (const k of ["alerts_on", "daily_digest_on", "weekly_digest_on", "morning_text_on"]) data[k] = f.has(k) ? "1" : "0";
    act(() => api("/settings", { method: "PUT", body: data }), "Saved");
  };
  $("[name=replies_on]").onchange = (e) => act(() => api("/settings", { method: "PUT", body: { replies_on: e.target.checked ? "1" : "0" } }), "Saved");
}

function kidDialog(k) {
  dialog(`<h2>${k.id ? "Edit" : "Add a kid"}</h2>
    <label>First name</label><input type="text" name="name" value="${esc(k.name)}" required>
    <label>Anything that shows up in their emails</label>
    <textarea name="details" placeholder="JK at Example Public School, Ms. Smith's class, bus route 123 · U6 soccer (Blue) · Saturday swim at the Y">${esc(k.details)}</textarea>
    <p class="hint">School, grade, teacher, bus route, teams, programs, daycare room. This is what lets Mailbox tell whose email it is. Skip birthdays and health info.</p>
    <div class="row center"><button class="btn ghost" value="cancel">Cancel</button><button class="btn primary" value="save">Save</button></div>`,
    (v, body) => v === "save" && act(() => api("/kids", { body: { id: k.id, ...Object.fromEntries(new FormData(body)) } }), "Saved"));
}

function personDialog(p) {
  dialog(`<h2>${p.id ? "Edit" : "Add a phone"}</h2>
    <label>Name</label><input type="text" name="name" value="${esc(p.name)}" required>
    <label>Mobile number</label><input type="tel" name="phone" value="${esc(p.phone)}" placeholder="613-555-0123" required>
    <label class="check"><input type="checkbox" name="alerts" ${p.alerts ? "checked" : ""}> Right-away alerts</label>
    <label class="check"><input type="checkbox" name="digests" ${p.digests ? "checked" : ""}> Morning, evening and week-ahead texts</label>
    <label>Their own iCloud calendar (optional, for double-booking warnings)</label>
    <input type="text" name="caldav_user" value="${esc(p.caldav_user)}" placeholder="their Apple ID email">
    <input type="text" name="caldav_password" value="${esc(p.caldav_password)}" placeholder="app-specific password" style="margin-top:6px" autocomplete="off">
    <input type="text" name="calendars" value="${esc(p.calendars)}" placeholder="calendars to check, e.g. Work, Home (blank = all)" style="margin-top:6px">
    <p class="hint">Only read, never changed. Make an app-specific password at account.apple.com.</p>
    <div class="row center"><button class="btn ghost" value="cancel">Cancel</button><button class="btn primary" value="save">Save</button></div>`, (v, body) => {
    if (v !== "save") return;
    const f = new FormData(body);
    act(() => api("/recipients", { body: { id: p.id, name: f.get("name"), phone: f.get("phone"), alerts: f.has("alerts"), digests: f.has("digests"), caldav_user: f.get("caldav_user"), caldav_password: f.get("caldav_password"), calendars: f.get("calendars") } }), "Saved");
  });
}

render();
setInterval(refreshStatus, 60_000);

async function renderToday() {
  const [events, todos, review, briefing] = await Promise.all([api("/items?days=7"), api("/todos"), api("/items?view=review"), api("/briefing")]);
  if (tab !== "today") return;
  const today = todayIso();
  const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate()+1);
  const next = [tomorrow.getFullYear(), String(tomorrow.getMonth()+1).padStart(2,"0"), String(tomorrow.getDate()).padStart(2,"0")].join("-");
  const on = (day) => events.filter(i => (i.occurrence_date || i.on || i.date) === day);
  const due = todos.open.filter(i => i.date && i.date <= next);
  const go = (t) => { tab=t; location.hash=t; render(); };
  const counts=Object.fromEntries(briefing.counts.map(x=>[x.status,x.count]));
  const read=(counts.processed||0)+(counts.ignored||0);
  const problems=(counts.error||0)+(counts.waiting||0);
  const sourceButton=(id,label)=>`<button class="brief-source" data-mail="${Number(id)}">${esc(label||"Original email")} ↗</button>`;
  const intelligence=`<section class="card briefing"><div class="eyebrow">YOUR EMAIL BRIEFING · LAST 7 DAYS</div><h2>Worth knowing</h2><p class="meta">${read} emails processed or filtered${problems?" · "+problems+" waiting or failed":""}.</p>${briefing.notices.length?briefing.notices.map(n=>`<article class="brief-entry"><strong>${esc((n.kid?n.kid+": ":"")+n.title)}</strong>${n.notes?`<p>${esc(n.notes)}</p>`:""}${sourceButton(n.email_id,n.subject)}</article>`).join(""):'<p class="meta">No undated notices found this week.</p>'}<details class="brief-recent"><summary>Recent email summaries</summary>${briefing.recent.map(e=>`<article class="brief-entry"><strong>${esc(e.subject)}</strong><p>${esc(e.summary||"No summary available")}</p>${sourceButton(e.id,"Read original")}</article>`).join("")||'<p class="meta">No recent relevant emails.</p>'}</details></section>`;
  const eventList = (items) => items.length ? items.map(i => `<div class="dashboard-event"><span class="event-symbol">▦</span><div><strong>${esc(title(i))}</strong><div class="meta">${esc(i.start_time ? niceTime(i.start_time) : "All day")}${i.location ? " · "+esc(i.location) : ""}${i.driver ? " · "+esc(i.driver) : ""}</div></div></div>`).join("") : '<p class="meta">Nothing scheduled.</p>';
  view.innerHTML = `<section class="today-hero"><div class="eyebrow">YOUR FAMILY AT A GLANCE</div><h2>Good ${new Date().getHours()<12?"morning":new Date().getHours()<18?"afternoon":"evening"}.</h2><p>${esc(new Intl.DateTimeFormat(undefined,{weekday:"long",month:"long",day:"numeric"}).format(new Date()))} · Here's what needs your attention.</p><div class="row"><button class="btn primary" data-go="upcoming">View calendar</button><button class="btn" data-go="inbox">Open mail</button></div></section>
  ${intelligence}<div class="dashboard-stats">${[[on(today).length,"Today","upcoming"],[todos.open.length,"Open tasks","todo"],[review.length,"Needs review","review"]].map(([n,label,t])=>`<button class="dashboard-stat" data-go="${t}"><strong>${n}</strong><span>${label}</span><span class="stat-arrow">↗</span></button>`).join("")}</div>
  <div class="dashboard-grid"><section class="card dashboard-panel"><h2>Today</h2>${eventList(on(today))}</section><section class="card dashboard-panel"><h2>Tomorrow</h2>${eventList(on(next))}</section><section class="card dashboard-panel"><h2>Needs attention</h2>${due.length ? due.map(i=>`<div class="dashboard-event"><button class="tick" data-done="${i.id}" aria-label="Complete task"></button><div><strong>${esc(title(i))}</strong><div class="meta ${dueClass(i.date)}">${esc(niceDate(i.date))}</div></div></div>`).join("") : '<p class="meta">No tasks due today or tomorrow.</p>'}<button class="btn ghost" data-go="todo">All tasks →</button></section><section class="card dashboard-panel"><h2>Check your mail</h2><p class="meta">${review.length ? review.length+" items are waiting for your review." : "You are all caught up."}</p><button class="btn ghost" data-go="review">Review items →</button></section></div>`;
  view.querySelectorAll("[data-mail]").forEach(b=>b.onclick=()=>openMail(Number(b.dataset.mail)));
  view.querySelectorAll("[data-go]").forEach(b=>b.onclick=()=>go(b.dataset.go));
  view.querySelectorAll("[data-done]").forEach(b=>b.onclick=()=>act(()=>api("/items/"+b.dataset.done+"/done",{body:{done:true}}),"Done"));
}

let calendarMode="month", calendarAnchor=new Date();
const isoDay=d=>[d.getFullYear(),String(d.getMonth()+1).padStart(2,"0"),String(d.getDate()).padStart(2,"0")].join("-");
function kidColor(k){return ["#9bc9ad","#9fc8ff","#86dab9","#d5a6ff","#f2d27c"][Array.from(k||"").reduce((a,x)=>a+x.charCodeAt(0),0)%5]}
async function renderCalendar(){
 const start=new Date(calendarAnchor); if(calendarMode==="month")start.setDate(1); if(calendarMode!=="agenda")start.setDate(start.getDate()-start.getDay());
 const count=calendarMode==="month"?42:calendarMode==="week"?7:30;
 const items=await api("/items?start="+isoDay(start)+"&days="+count); if(tab!=="upcoming")return;
 const dates=Array.from({length:count},(_,n)=>{const d=new Date(start);d.setDate(d.getDate()+n);return d});
 const spans=items.map((i,n)=>{const duration=i.date&&i.end_date?Math.max(0,Math.round((Date.parse(i.end_date)-Date.parse(i.date))/86400000)):0;const first=i.repeat_until?i.on:i.date||i.on;const end=new Date(first+"T12:00:00");end.setDate(end.getDate()+duration);return {i,n,first,last:isoDay(end),duration}});
 const label=i=>esc(title(i));
 const eventButton=({i,n})=>`<button class="calendar-event" style="--kid:${i.no_school?"var(--accent)":kidColor(i.kid)}" data-event="${n}">${esc(i.start_time?niceTime(i.start_time)+" ":"")}${label(i)}${i.driver?" · "+esc(i.driver):""}${i.conflict?" ⚠":""}</button>`;
 const cell=(d,entries)=>`<section class="calendar-cell ${isoDay(d)===todayIso()?"current":""}"><strong>${esc(d.toLocaleDateString(undefined,{weekday:"short",day:"numeric"}))}</strong>${entries.map(eventButton).join("")}</section>`;
 const weeks=[];for(let offset=0;offset<dates.length;offset+=7){const week=dates.slice(offset,offset+7),first=isoDay(week[0]),last=isoDay(week[week.length-1]);const bars=spans.filter(s=>s.duration>0&&s.first<=last&&s.last>=first);const lanes=[];const segments=bars.map(s=>{const left=week.findIndex(d=>isoDay(d)>=s.first),right=week.filter(d=>isoDay(d)<=s.last).length;let lane=lanes.findIndex(end=>end<=left);if(lane<0)lane=lanes.length;lanes[lane]=right;return `<button class="calendar-span" style="grid-column:${left+1}/${right+1};grid-row:${lane+1};--kid:${s.i.no_school?"var(--accent)":kidColor(s.i.kid)}" data-event="${s.n}">${s.first<first?"‹ ":""}${label(s.i)}${s.last>last?" ›":""}</button>`});weeks.push(`<div class="calendar-week" style="--lanes:${lanes.length}"><div class="calendar-week-days">${week.map(d=>cell(d,spans.filter(s=>!s.duration&&s.i.on===isoDay(d))).replace('class="calendar-cell ','class="calendar-cell '+(d.getMonth()!==calendarAnchor.getMonth()&&calendarMode==="month"?"outside ":"")).replace(esc(d.toLocaleDateString(undefined,{weekday:"short",day:"numeric"})),String(d.getDate()))).join("")}</div><div class="calendar-bars">${segments.join("")}</div></div>`)}
 view.innerHTML=`<div class="calendar-head"><h2>${esc(calendarAnchor.toLocaleDateString(undefined,{month:"long",year:"numeric"}))}</h2><div class="row"><button class="btn" data-shift="-1">←</button><button class="btn" data-now>Today</button><button class="btn" data-shift="1">→</button></div><div class="row">${["month","week","agenda"].map(m=>`<button class="btn ${m===calendarMode?"primary":""}" data-mode="${m}">${m}</button>`).join("")}</div></div><div class="calendar-grid ${calendarMode}">${calendarMode==="agenda"?dates.map(d=>cell(d,spans.filter(s=>s.first<=isoDay(d)&&s.last>=isoDay(d)))).join(""):`<div class="calendar-weekdays">${["Sun","Mon","Tue","Wed","Thu","Fri","Sat"].map(d=>`<span>${d}</span>`).join("")}</div>${weeks.join("")}`}</div>`;
 view.querySelectorAll("[data-event]").forEach(b=>b.onclick=()=>openEvent(items[Number(b.dataset.event)]));
 view.querySelectorAll("[data-mode]").forEach(b=>b.onclick=()=>{calendarMode=b.dataset.mode;render()});
 view.querySelectorAll("[data-shift]").forEach(b=>b.onclick=()=>{const n=Number(b.dataset.shift);if(calendarMode==="month"){calendarAnchor.setDate(1);calendarAnchor.setMonth(calendarAnchor.getMonth()+n)}else calendarAnchor.setDate(calendarAnchor.getDate()+n*count);render()});
 view.querySelector("[data-now]").onclick=()=>{calendarAnchor=new Date();render()};
}
let askMessages=[],askBusy=false;
async function renderAsk(){
 view.innerHTML=`<div class="calendar-head"><div><div class="eyebrow">LOCAL AI · PRIVATE</div><h2>Ask Mailbox.</h2></div><button class="btn" id="ask-clear">Clear chat</button></div><section class="card chat-shell"><div id="chat-log" role="log" aria-live="polite"></div><div class="row chat-suggestions">${["What do the kids need tomorrow?","Are there any school payments outstanding?","When is the next PA day?","Do we have anything planned this weekend?"].map(q=>`<button class="btn" data-question="${esc(q)}">${esc(q)}</button>`).join("")}</div><form id="ask-form" class="chat-compose"><textarea aria-label="Your question" placeholder="Ask about your family…" required maxlength="1000" name="question"></textarea><button class="btn primary" type="submit">Send ↑</button></form></section>`;
 const form=$("#ask-form");
 const paint=()=>{const log=$("#chat-log");if(!log||tab!=="ask")return;log.innerHTML=askMessages.length?askMessages.map(m=>`<div class="chat-message ${m.role}"><small>${m.role==="user"?"You":"Mailbox"}</small><div>${esc(m.content)}</div></div>`).join(""):`<div class="chat-welcome"><h2>How can I help?</h2><p class="meta">Ask about upcoming events, school dates and outstanding tasks.</p></div>`;if(askBusy)log.insertAdjacentHTML("beforeend",'<p class="meta">Thinking locally…</p>');form.querySelector("button").disabled=askBusy;log.scrollTop=log.scrollHeight};
 paint();$("#ask-clear").onclick=()=>{if(!askBusy){askMessages=[];paint()}};
 view.querySelectorAll("[data-question]").forEach(b=>b.onclick=()=>{if(!askBusy){form.elements.question.value=b.dataset.question;form.requestSubmit()}});
 form.onsubmit=async e=>{e.preventDefault();if(askBusy)return;const question=form.elements.question.value.trim();if(!question)return;askMessages.push({role:"user",content:question});form.reset();askBusy=true;paint();try{const r=await api("/ask",{body:{question}});askMessages.push({role:"assistant",content:r.answer})}catch(e){askMessages.push({role:"assistant",content:"Unable to answer: "+e.message})}finally{askBusy=false;if(tab==="ask")renderAsk()}};
}
async function renderFamily(){
 const [kids,events,todos]=await Promise.all([api("/kids"),api("/items?days=30"),api("/todos")]);if(tab!=="family")return;
 view.innerHTML=`<div class="calendar-head"><div><div class="eyebrow">YOUR HOUSEHOLD</div><h2>Family.</h2></div><button class="btn" id="family-settings">Manage profiles</button></div><div class="dashboard-grid">${kids.map(k=>{const upcoming=events.filter(i=>i.kid===k.name),tasks=todos.open.filter(i=>i.kid===k.name);return `<section class="card family-profile"><div class="family-heading"><div class="family-avatar" style="--kid:${kidColor(k.name)}">${esc(k.name.slice(0,1).toUpperCase())}</div><div><h2>${esc(k.name)}</h2><p class="meta">${esc(k.details||"No profile details yet")}</p></div></div><div class="family-counts"><div><strong>${upcoming.length}</strong><span>Upcoming events</span></div><div><strong>${tasks.length}</strong><span>Open tasks</span></div></div><h3>Next 30 days</h3>${upcoming.slice(0,6).map(i=>`<button class="family-entry" data-family-event="${events.indexOf(i)}"><strong>${esc(title(i))}</strong><span class="meta">${esc(when(i,i.on))}</span></button>`).join("")||'<p class="meta">Nothing scheduled.</p>'}<h3>Outstanding tasks</h3>${tasks.map(i=>`<button class="family-entry" data-family-task="${todos.open.indexOf(i)}"><strong>${esc(i.title)}</strong><span class="meta">${esc(niceDate(i.date))}</span></button>`).join("")||'<p class="meta">All caught up.</p>'}</section>`}).join("")||'<div class="empty"><strong>No profiles yet</strong>Add your family in Manage profiles.</div>'}</div>`;
 $("#family-settings").onclick=()=>{tab="setup";location.hash=tab;render()};
 view.querySelectorAll("[data-family-event]").forEach(b=>b.onclick=()=>openEvent(events[Number(b.dataset.familyEvent)]));
 view.querySelectorAll("[data-family-task]").forEach(b=>b.onclick=()=>openEvent(todos.open[Number(b.dataset.familyTask)]));
}
async function renderActivity(){
 const [s,emails]=await Promise.all([api("/status"),api("/emails?show=all")]);if(tab!=="activity")return;
 view.innerHTML=`<h2 class="section-title">Processing centre</h2><div class="dashboard-stats">${[[s.counts.waiting,"Waiting"],[s.counts.errors,"Errors"],[s.counts.thisMonthLocal,"Local AI this month"]].map(([n,t])=>`<div class="dashboard-stat"><strong>${n}</strong><span>${t}</span></div>`).join("")}</div><button class="btn primary" id="poll-now">Check inbox now</button><p class="meta">Recent email processing outcomes · ${esc(s.lastPoll||"No poll recorded")}</p>${emails.map(e=>`<article class="card"><h3>${esc(e.subject)}</h3><div class="meta">${esc(e.status)} · ${esc(e.engine||"Not assigned")}</div>${e.error?`<p class="warn">${esc(e.error)}</p>`:""}<div class="row"><button class="btn" data-mail="${e.id}">Details</button>${["error","waiting"].includes(e.status)?`<button class="btn" data-retry="${e.id}">Retry</button>`:""}</div></article>`).join("")}`;
 $("#poll-now").onclick=()=>act(()=>api("/check-now",{body:{}}),"Inbox checked");
 view.querySelectorAll("[data-mail]").forEach(b=>b.onclick=()=>openMail(b.dataset.mail));
 view.querySelectorAll("[data-retry]").forEach(b=>b.onclick=()=>{if(confirm("Reprocess this email? Existing calendar items may be replaced."))act(()=>api("/emails/"+b.dataset.retry+"/reprocess",{body:{}}),"Reprocessed")});
}
