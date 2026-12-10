import { createDAVClient } from "tsdav";
import { DateTime } from "luxon";
import { config } from "./config.js";
import { db, type ItemRow, type Recipient } from "./db.js";
import { log, errMsg } from "./log.js";

export type Busy = { person: string; what: string[] };

function field(ics: string, name: string) {
  const m = ics.replace(/\r?\n[ \t]/g, "").match(new RegExp(`^${name}[^:\\n]*:(.*)$`, "m"));
  return m?.[1]?.trim() ?? "";
}

/** What's on one person's own calendars during [start, end). All-day things (birthdays, holidays) don't count as busy. */
export async function busyDuring(p: Recipient, start: DateTime, end: DateTime): Promise<string[]> {
  if (!p.caldav_user || !p.caldav_password) return [];
  const client = await createDAVClient({
    serverUrl: config.caldav.url,
    credentials: { username: p.caldav_user, password: p.caldav_password },
    authMethod: "Basic",
    defaultAccountType: "caldav",
  });
  const wanted = (p.calendars ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const calendars = (await client.fetchCalendars()).filter((c) => {
    const name = String(c.displayName ?? "").toLowerCase();
    if (name === config.caldav.calendar.toLowerCase()) return false; // the Kids calendar itself
    return wanted.length ? wanted.includes(name) : true;
  });
  const what: string[] = [];
  for (const calendar of calendars) {
    const objects = await client.fetchCalendarObjects({
      calendar,
      timeRange: { start: start.toUTC().toISO()!, end: end.toUTC().toISO()! },
    });
    for (const o of objects) {
      const ics = String(o.data ?? "");
      if (/DTSTART;VALUE=DATE:/.test(ics) || field(ics, "TRANSP") === "TRANSPARENT") continue;
      what.push(field(ics, "SUMMARY") || "busy");
    }
  }
  return what;
}

/** For a timed item: who's busy at that time. Only people who set up their own calendar are checked. */
export async function whoIsBusy(item: ItemRow): Promise<{ checked: number; busy: Busy[] }> {
  if (!item.date || !item.start_time) return { checked: 0, busy: [] };
  const start = DateTime.fromISO(`${item.date}T${item.start_time}`, { zone: config.tz });
  const end = item.end_time ? DateTime.fromISO(`${item.end_date ?? item.date}T${item.end_time}`, { zone: config.tz }) : start.plus({ hours: 1 });
  const people = (db.prepare("SELECT * FROM recipients WHERE caldav_user IS NOT NULL AND caldav_user != ''").all() as Recipient[]).filter(
    (p) => !item.driver_id || p.id === item.driver_id,
  );
  const busy: Busy[] = [];
  for (const p of people) {
    try {
      const what = await busyDuring(p, start, end > start ? end : start.plus({ hours: 1 }));
      if (what.length) busy.push({ person: p.name, what });
    } catch (e) {
      log("conflicts", `couldn't read ${p.name}'s calendar:`, errMsg(e));
    }
  }
  return { checked: people.length, busy };
}

/**
 * Work out the double-booking note for an item and store it.
 * With a driver: is *they* busy? Without one: is *everyone* busy?
 */
export async function checkConflict(item: ItemRow): Promise<string | null> {
  if (config.dryRun && !process.env.CHECK_CONFLICTS_IN_DRY_RUN) return null;
  const { checked, busy } = await whoIsBusy(item);
  let note: string | null = null;
  if (checked && item.driver_id && busy.length) note = `${busy[0].person} has ${busy[0].what.join(", ")} then`;
  else if (checked > 1 && busy.length === checked) note = `Everyone's busy: ${busy.map((b) => `${b.person} (${b.what.join(", ")})`).join("; ")}`;
  db.prepare("UPDATE items SET conflict = ? WHERE id = ?").run(note, item.id);
  return note;
}
