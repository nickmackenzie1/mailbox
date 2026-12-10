import { DateTime } from "luxon";
import { config } from "./config.js";
import { db, type ItemRow } from "./db.js";
import { eventTitle } from "./calendar.js";

function itemsBetween(from: string, to: string) {
  return db
    .prepare(
      `SELECT * FROM items WHERE status = 'added'
       AND ((date BETWEEN ? AND ?) OR (date < ? AND end_date >= ?))
       ORDER BY date, COALESCE(start_time, '00:00')`,
    )
    .all(from, to, from, from) as ItemRow[];
}

function pendingCount() {
  return (db.prepare("SELECT COUNT(*) AS n FROM items WHERE status = 'pending'").get() as { n: number }).n;
}

function time(hhmm: string) {
  return DateTime.fromFormat(hhmm, "HH:mm").toFormat("h:mm").replace(":00", "");
}

function line(i: ItemRow) {
  return `${i.start_time ? time(i.start_time) + " " : ""}${eventTitle(i)}${i.amount && !eventTitle(i).includes(i.amount) ? ` (${i.amount})` : ""}`;
}

function reviewNote() {
  const n = pendingCount();
  return n ? `\n\n${n} thing${n === 1 ? "" : "s"} waiting for a check in Mailbox.` : "";
}

/** "Tomorrow: …" — null when there's nothing tomorrow. */
export function dailyDigest(now = DateTime.now().setZone(config.tz)): string | null {
  const d = now.plus({ days: 1 }).toISODate()!;
  const items = itemsBetween(d, d);
  if (!items.length) return null;
  return `Tomorrow (${now.plus({ days: 1 }).toFormat("ccc LLL d")}):\n` + items.map((i) => "• " + line(i)).join("\n") + reviewNote();
}

/** The week ahead, Monday to Sunday (or the next 7 days). */
export function weeklyDigest(now = DateTime.now().setZone(config.tz)): string | null {
  const start = now.plus({ days: 1 }).startOf("day");
  const end = start.plus({ days: 6 });
  const items = itemsBetween(start.toISODate()!, end.toISODate()!);
  if (!items.length) return null;
  const byDay = new Map<string, ItemRow[]>();
  for (const i of items) {
    const key = i.date! < start.toISODate()! ? start.toISODate()! : i.date!;
    byDay.set(key, [...(byDay.get(key) ?? []), i]);
  }
  const parts = [...byDay.entries()].map(
    ([day, list]) => `${DateTime.fromISO(day).toFormat("ccc d")}: ${list.map(line).join("; ")}`,
  );
  return `This week:\n` + parts.join("\n") + reviewNote();
}
