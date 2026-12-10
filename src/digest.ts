import { DateTime } from "luxon";
import { config } from "./config.js";
import { db, getSetting, TODO_KINDS, type ItemRow } from "./db.js";
import { eventTitle, occurrences } from "./calendar.js";

type Occ = ItemRow & { on: string };

/** Everything on the calendar between two dates, with weekly repeats expanded. */
export function occurrencesBetween(from: string, to: string): Occ[] {
  const items = db
    .prepare("SELECT * FROM items WHERE status = 'added' AND date <= ? AND COALESCE(repeat_until, end_date, date) >= ?")
    .all(to, from) as ItemRow[];
  const out: Occ[] = [];
  for (const i of items) for (const on of occurrences(i, from, to)) out.push({ ...i, on });
  return out.sort((a, b) => (a.on + (a.start_time ?? "00:00")).localeCompare(b.on + (b.start_time ?? "00:00")));
}

const pendingCount = () => (db.prepare("SELECT COUNT(*) AS n FROM items WHERE status = 'pending'").get() as { n: number }).n;
const driverName = (id: number | null) =>
  id ? (db.prepare("SELECT name FROM recipients WHERE id = ?").get(id) as { name: string } | undefined)?.name : undefined;

function time(hhmm: string) {
  return DateTime.fromFormat(hhmm, "HH:mm").toFormat("h:mma").replace(":00", "").toLowerCase();
}

function line(i: ItemRow) {
  const t = eventTitle(i);
  const who = driverName(i.driver_id);
  return `${i.start_time ? time(i.start_time) + " " : ""}${t}${i.amount && !t.includes(i.amount) ? ` (${i.amount})` : ""}${who ? ` — ${who}` : ""}${i.done_at ? " ✓" : ""}`;
}

function reviewNote() {
  const n = pendingCount();
  return n ? `\n${n} thing${n === 1 ? "" : "s"} to check in Mailbox.` : "";
}

const replies = () => getSetting("replies_on") === "1";

/** Things to do that aren't done, due on or before `by`. */
function openTodosBy(by: string) {
  return db
    .prepare(
      `SELECT * FROM items WHERE kind IN (${TODO_KINDS.map(() => "?").join(",")}) AND kind NOT IN ('bring','registration')
       AND status = 'added' AND done_at IS NULL AND date IS NOT NULL AND date <= ? ORDER BY date`,
    )
    .all(...TODO_KINDS, by) as ItemRow[];
}

/** Evening text: tomorrow's events, plus anything due tomorrow (or overdue) that isn't done. Null when there's nothing. */
export function dailyDigest(now = DateTime.now().setZone(config.tz)): string | null {
  const tomorrow = now.plus({ days: 1 });
  const d = tomorrow.toISODate()!;
  const isOpenTodo = (i: ItemRow) => TODO_KINDS.includes(i.kind) && !["bring", "registration"].includes(i.kind);
  // Due things go in "Not done yet" (or nowhere, if they're done); everything else is listed for tomorrow.
  const events = occurrencesBetween(d, d).filter((i) => !isOpenTodo(i));
  const nudges = openTodosBy(d);
  const conflicts = events.filter((e) => e.conflict);
  if (!events.length && !nudges.length) return null;
  const parts = [];
  if (events.length) parts.push(`Tomorrow (${tomorrow.toFormat("ccc LLL d")}):\n` + events.map((i) => "• " + line(i)).join("\n"));
  const todo = nudges;
  if (todo.length) {
    parts.push(
      "Not done yet:\n" +
        todo.map((i) => `• ${eventTitle(i)}${i.date! < d ? " (overdue)" : " (due tomorrow)"}${replies() ? ` — DONE ${i.id}` : ""}`).join("\n"),
    );
  }
  for (const c of conflicts) parts.push(`Heads up: ${c.conflict}.`);
  return parts.join("\n\n") + reviewNote();
}

/** The week ahead. */
export function weeklyDigest(now = DateTime.now().setZone(config.tz)): string | null {
  const start = now.plus({ days: 1 }).startOf("day");
  const end = start.plus({ days: 6 });
  const items = occurrencesBetween(start.toISODate()!, end.toISODate()!);
  if (!items.length) return null;
  const byDay = new Map<string, Occ[]>();
  for (const i of items) byDay.set(i.on, [...(byDay.get(i.on) ?? []), i]);
  const parts = [...byDay.entries()].map(([day, list]) => `${DateTime.fromISO(day).toFormat("ccc d")}: ${list.map(line).join("; ")}`);
  return `This week:\n` + parts.join("\n") + reviewNote();
}

export function isNoSchool(date: string): ItemRow | undefined {
  return occurrencesBetween(date, date).find((i) => i.no_school);
}

/**
 * School-day morning text: no-school notice, what to bring, what's due today, today's events,
 * and registrations opening today. Null when there's nothing worth a text (or it's a weekend).
 */
export function morningText(now = DateTime.now().setZone(config.tz)): string | null {
  if (now.weekday > 5) return null;
  const d = now.toISODate()!;
  const off = isNoSchool(d);
  const today = occurrencesBetween(d, d);
  const bring = today.filter((i) => i.kind === "bring" && !i.done_at);
  const due = today.filter((i) => ["deadline", "form", "payment"].includes(i.kind) && !i.done_at);
  const regs = today.filter((i) => i.kind === "registration");
  const events = today.filter((i) => i.kind === "event" && !i.no_school);
  if (!off && !bring.length && !due.length && !regs.length && !events.length) return null;

  const parts: string[] = [];
  if (off) parts.push(`No school today — ${off.title}.`);
  if (bring.length) parts.push("Bring today:\n" + bring.map((i) => `• ${i.kid ? i.kid + ": " : ""}${i.title}${i.notes ? ` (${i.notes})` : ""}`).join("\n"));
  if (due.length) parts.push("Due today:\n" + due.map((i) => `• ${eventTitle(i)}${replies() ? ` — DONE ${i.id}` : ""}`).join("\n"));
  if (regs.length) parts.push("Registration opens today:\n" + regs.map((i) => "• " + line(i)).join("\n"));
  if (events.length) parts.push("Today:\n" + events.map((i) => "• " + line(i)).join("\n"));
  return parts.join("\n\n");
}
