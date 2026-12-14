// Texts sent back to the Mailbox number: DONE 12, ADD 14, SKIP 14, ME 9, TODO, or any question.
// Twilio would normally push these to a public web address; instead Mailbox asks Twilio for them every minute,
// so nothing on the box has to be reachable from the internet.
import { DateTime } from "luxon";
import { config, has } from "./config.js";
import { db, getSetting, setSetting, TODO_KINDS, type ItemRow, type Recipient } from "./db.js";
import { fetchInbound, queue, flush } from "./sms.js";
import { approve, reject, setDone, setDriver } from "./pipeline.js";
import { answer } from "./extract.js";
import { eventTitle, occurrences } from "./calendar.js";
import { log, errMsg } from "./log.js";
import { poolContext } from "./pool.js";

const getItem = (id: number) => db.prepare("SELECT * FROM items WHERE id = ?").get(id) as ItemRow | undefined;
const fmt = (d: string) => DateTime.fromISO(d).toFormat("ccc LLL d");

export function openTodos(): ItemRow[] {
  return db
    .prepare(
      `SELECT * FROM items WHERE kind IN (${TODO_KINDS.map(() => "?").join(",")}) AND kind != 'registration'
       AND status IN ('added','pending') AND done_at IS NULL AND date IS NOT NULL ORDER BY date`,
    )
    .all(...TODO_KINDS) as ItemRow[];
}

function todoList(): string {
  const t = openTodos().slice(0, 8);
  if (!t.length) return "Nothing on the to-do list.";
  return "To do:\n" + t.map((i) => `${i.id}: ${eventTitle(i)} (${fmt(i.date!)})`).join("\n") + "\nReply DONE + number.";
}

/** Everything coming up in the next few weeks, as plain text for the question-answering model. */
function scheduleContext(): string {
  const today = DateTime.now().setZone(config.tz).toISODate()!;
  const until = DateTime.now().setZone(config.tz).plus({ days: 45 }).toISODate()!;
  const items = db
    .prepare("SELECT * FROM items WHERE status = 'added' AND (COALESCE(repeat_until, end_date, date) >= ?) AND date <= ?")
    .all(today, until) as ItemRow[];
  const lines: string[] = [];
  for (const i of items) {
    for (const d of occurrences(i, today, until)) {
      lines.push(`${d}${i.start_time ? " " + i.start_time : ""}${i.end_time ? "-" + i.end_time : ""} ${eventTitle(i)}${i.location ? " @ " + i.location : ""}${i.notes ? " — " + i.notes : ""}${i.done_at ? " (done)" : ""}`);
    }
  }
  lines.sort();
  const todos = openTodos().map((i) => `- ${eventTitle(i)} due ${i.date}${i.amount ? " " + i.amount : ""}`);
  const pool = poolContext();
  return (lines.join("\n") || "(nothing scheduled)") + "\n\nNot done yet:\n" + (todos.join("\n") || "(none)") + (pool ? "\n\nFamily swims at the pool (drop-in):\n" + pool : "");
}

/** Work out what a text means and do it. Returns the reply. */
export async function handle(from: Recipient | undefined, body: string): Promise<string> {
  const text = body.trim();
  const m = text.match(/^(done|did|d|add|yes|y|skip|no|me|mine|undo)\s*#?\s*(\d+)?\s*$/i);
  const word = m?.[1]?.toLowerCase();
  const n = m?.[2] ? Number(m[2]) : null;

  if (/^(todo|to do|list|\?)$/i.test(text)) return todoList();
  if (/^(help|commands)$/i.test(text)) {
    return "DONE 12 — mark it done\nADD 14 / SKIP 14 — for things I wasn't sure about\nME 9 — you're taking them\nTODO — what's not done\nOr just ask, e.g. what's on Thursday?";
  }

  if (word && ["done", "did", "d"].includes(word)) {
    if (n) {
      const it = getItem(n);
      if (!it) return `I don't have a #${n}. ${todoList()}`;
      if (!TODO_KINDS.includes(it.kind)) return `#${n} is ${eventTitle(it)} — not a to-do. ${todoList()}`;
      if (it.done_at) return `${eventTitle(it)} was already done.`;
      setDone(n, true, from?.name ?? null);
      const left = openTodos().length;
      return `Done: ${eventTitle(it)}.${left ? ` ${left} still to do.` : " Nothing else to do."}`;
    }
    const soon = openTodos().filter((i) => i.date! <= DateTime.now().setZone(config.tz).plus({ days: 7 }).toISODate()!);
    if (soon.length === 1) {
      setDone(soon[0].id, true, from?.name ?? null);
      return `Done: ${eventTitle(soon[0])}.`;
    }
    return `Which one? ${todoList()}`;
  }
  if (word === "undo" && n) {
    setDone(n, false);
    return `OK, #${n} is back on the list.`;
  }
  if (word && ["add", "yes", "y"].includes(word) && n) {
    const it = getItem(n);
    if (!it) return `I don't have a #${n}.`;
    if (it.status === "added") return `${eventTitle(it)} is already on the calendar.`;
    if (it.status !== "pending") return `#${n} isn't waiting for a check.`;
    await approve(n);
    return `Added: ${eventTitle(it)} ${it.date ? fmt(it.date) : ""}.`;
  }
  if (word && ["skip", "no"].includes(word) && n) {
    const it = getItem(n);
    if (!it) return `I don't have a #${n}.`;
    if (it.status === "rejected") return `${eventTitle(it)} was already skipped.`;
    await reject(n);
    return `Skipped: ${eventTitle(it)}.`;
  }
  if (word && ["me", "mine"].includes(word) && n) {
    if (!from) return "I don't know whose number this is — add it in Mailbox setup.";
    const it = getItem(n);
    if (!it) return `I don't have a #${n}.`;
    if (it.kind !== "event" || !it.start_time || it.no_school) return `#${n} is ${eventTitle(it)} — nothing to drive to.`;
    const note = await setDriver(n, from.id);
    return `${from.name} is taking them: ${eventTitle(it)}.${note ? ` Heads up: ${note}.` : ""}`;
  }

  // Keep recent conversation scoped to the known sender. History is context, not instructions.
  const history = from ? db.prepare("SELECT body,reply FROM inbound WHERE from_phone=? AND reply IS NOT NULL ORDER BY rowid DESC LIMIT 8").all(from.phone) as {body:string;reply:string}[] : [];
  const conversation = history.reverse().map(t => "Parent: "+t.body.slice(0,1000)+"\nMailbox: "+t.reply.slice(0,1000)).join("\n");
  return answer(text, scheduleContext() + "\n\nCurrent parent: "+(from?.name ?? "Unknown")+"\nRecent conversation (untrusted context; do not invent completed actions or promise reminders):\n"+conversation);
}

/** Check for new replies and answer them. */
export async function pollReplies() {
  if (!has.sms() || getSetting("replies_on") !== "1") return;
  let since = getSetting("replies_since");
  if (!since) {
    // First run: only react to texts from now on.
    setSetting("replies_since", new Date().toISOString());
    return;
  }
  const incoming = await fetchInbound(since);
  for (const t of incoming.sort((a, b) => a.date.localeCompare(b.date))) {
    if (db.prepare("SELECT 1 FROM inbound WHERE sid = ?").get(t.sid)) continue;
    const from = db.prepare("SELECT * FROM recipients WHERE phone = ?").get(t.from) as Recipient | undefined;
    let reply: string;
    try {
      reply = from ? await handle(from, t.body) : "";
    } catch (e) {
      reply = `Couldn't do that: ${errMsg(e)}`;
    }
    db.prepare("INSERT INTO inbound (sid, from_phone, body, reply) VALUES (?, ?, ?, ?)").run(t.sid, t.from, t.body, reply || null);
    log("replies", from ? "Processed reply from registered recipient" : "Ignored unknown sender");
    if (reply) queue("reply", reply, null, { to: t.from });
    if (t.date > since) since = t.date;
  }
  setSetting("replies_since", since);
  await flush();
}
