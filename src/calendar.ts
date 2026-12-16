import { createDAVClient, type DAVCalendar } from "tsdav";
import { DateTime } from "luxon";
import crypto from "node:crypto";
import { config, has } from "./config.js";
import { db, type ItemRow, type EmailRow } from "./db.js";
import { log } from "./log.js";

type Client = Awaited<ReturnType<typeof createDAVClient>>;
const cache = new Map<string, { client: Client; calendar: DAVCalendar }>();

/** Log in to iCloud and find a calendar by name (the Kids calendar unless told otherwise). */
export async function connect(name = config.caldav.calendar) {
  const hit = cache.get(name.toLowerCase());
  if (hit) return hit;
  const client = await createDAVClient({
    serverUrl: config.caldav.url,
    credentials: { username: config.caldav.user, password: config.caldav.password },
    authMethod: "Basic",
    defaultAccountType: "caldav",
  });
  const calendars = await client.fetchCalendars();
  const want = name.toLowerCase();
  const calendar = calendars.find((c) => String(c.displayName ?? "").toLowerCase() === want);
  if (!calendar) {
    const names = calendars.map((c) => c.displayName).filter(Boolean).join(", ");
    throw new Error(`No calendar named "${name}". Found: ${names || "none"}`);
  }
  const out = { client, calendar };
  cache.set(want, out);
  return out;
}

/** Write a ready-made .ics to a named calendar. Returns its URL. */
export async function putIcs(calendarName: string, uid: string, ics: string): Promise<string> {
  if (config.dryRun || !has.calendar()) {
    log("calendar", config.dryRun ? "DRY RUN" : "not set up", `→ ${calendarName}:`, ics.match(/SUMMARY:(.*)/)?.[1], ics.match(/RRULE:(.*)/)?.[1] ?? "");
    return "dry-run";
  }
  const { client, calendar } = await connect(calendarName);
  const filename = `${uid.split("@")[0]}.ics`;
  const res = await client.createCalendarObject({ calendar, filename, iCalString: ics });
  if (!res.ok) throw new Error(`calendar write failed: ${res.status} ${res.statusText}`);
  return new URL(filename, calendar.url.endsWith("/") ? calendar.url : calendar.url + "/").toString();
}

export async function deleteUrl(calendarName: string, url: string) {
  if (!url || url === "dry-run" || config.dryRun || !has.calendar()) return;
  const { client } = await connect(calendarName);
  const res = await client.deleteCalendarObject({ calendarObject: { url } });
  if (!res.ok && res.status !== 404) throw new Error(`calendar delete failed: ${res.status}`);
}

export const icsText = esc;
export const icsFold = fold;

export async function listCalendars(): Promise<string[]> {
  const client = await createDAVClient({
    serverUrl: config.caldav.url,
    credentials: { username: config.caldav.user, password: config.caldav.password },
    authMethod: "Basic",
    defaultAccountType: "caldav",
  });
  return (await client.fetchCalendars()).map((c) => String(c.displayName ?? "")).filter(Boolean);
}

const PREFIX: Record<string, string> = { deadline: "Due: ", form: "Form due: ", payment: "Pay: ", bring: "Bring: ", registration: "Registration opens: " };

export function eventTitle(item: Pick<ItemRow, "kind" | "title" | "kid"> & { no_school?: number | boolean | null }) {
  const pre = item.no_school && !/no school/i.test(item.title) ? "No school: " : PREFIX[item.kind] ?? "";
  return `${item.kid ? item.kid + ": " : ""}${pre}${item.title}`;
}

/** Dates (YYYY-MM-DD) an item happens on within [from, to], following weekly repeats. */
export function occurrences(item: Pick<ItemRow, "date" | "end_date" | "repeat_until">, from: string, to: string): string[] {
  if (!item.date) return [];
  const out: string[] = [];
  let d = DateTime.fromISO(item.date);
  const last = DateTime.fromISO(item.repeat_until ?? item.date);
  const span = item.end_date ? DateTime.fromISO(item.end_date).diff(DateTime.fromISO(item.date), "days").days : 0;
  for (let n = 0; d <= last && n < 200; n++, d = d.plus({ weeks: 1 })) {
    const start = d.toISODate()!;
    const end = d.plus({ days: span }).toISODate()!;
    if (end >= from && start <= to) out.push(start < from ? from : start);
    if (!item.repeat_until) break;
  }
  return out;
}

function esc(s: string) {
  return s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
}

/** iCalendar lines must be folded at 75 octets. */
function fold(line: string) {
  const bytes = Buffer.from(line, "utf8");
  if (bytes.length <= 75) return line;
  const parts: string[] = [];
  let cur = "";
  for (const ch of line) {
    if (Buffer.byteLength(cur + ch, "utf8") > (parts.length ? 74 : 75)) {
      parts.push(cur);
      cur = ch;
    } else cur += ch;
  }
  parts.push(cur);
  return parts.join("\r\n ");
}

const utc = (d: DateTime) => d.toUTC().toFormat("yyyyMMdd'T'HHmmss'Z'");
const day = (iso: string) => iso.replace(/-/g, "");

// ─── Time zone ─────────────────────────────────────────────────────────────────
// Timed events are written in local time with a TZID, not as UTC. A weekly event written in UTC
// keeps the same UTC time all year, so it jumps an hour on the local clock when daylight saving
// starts or ends. With a TZID (and the zone's rules in a VTIMEZONE) "4pm Sunday" stays 4pm.

/** "DTSTART;TZID=America/Toronto:20270307T160000" style value: local wall-clock time. */
export function localStamp(d: DateTime) {
  return d.setZone(config.tz).toFormat("yyyyMMdd'T'HHmmss");
}

let vtzCache: string[] | null = null;
/** VTIMEZONE for config.tz: every offset change from last year to four years out, worked out from the tz database. */
export function vtimezone(): string[] {
  if (vtzCache) return vtzCache;
  const zone = config.tz;
  const from = DateTime.utc().startOf("year").minus({ years: 1 });
  const to = from.plus({ years: 6 });
  const fmtOffset = (mins: number) => `${mins < 0 ? "-" : "+"}${String(Math.floor(Math.abs(mins) / 60)).padStart(2, "0")}${String(Math.abs(mins) % 60).padStart(2, "0")}`;
  const parts: string[] = [];
  let prev = from.setZone(zone);
  for (let t = from.plus({ hours: 1 }); t < to; t = t.plus({ hours: 1 })) {
    const cur = t.setZone(zone);
    if (cur.offset !== prev.offset) {
      // The component starts at the local time just before the change, written in the old offset.
      const onset = t.setZone(`UTC${fmtOffset(prev.offset).replace(/(\d\d)(\d\d)$/, "$1:$2")}`).toFormat("yyyyMMdd'T'HHmmss");
      const kind = cur.isInDST ? "DAYLIGHT" : "STANDARD";
      parts.push(`BEGIN:${kind}`, `DTSTART:${onset}`, `TZOFFSETFROM:${fmtOffset(prev.offset)}`, `TZOFFSETTO:${fmtOffset(cur.offset)}`, `TZNAME:${cur.offsetNameShort}`, `END:${kind}`);
    }
    prev = cur;
  }
  if (!parts.length) {
    const off = fmtOffset(prev.offset);
    parts.push("BEGIN:STANDARD", "DTSTART:19700101T000000", `TZOFFSETFROM:${off}`, `TZOFFSETTO:${off}`, `TZNAME:${prev.offsetNameShort}`, "END:STANDARD");
  }
  vtzCache = ["BEGIN:VTIMEZONE", `TZID:${zone}`, ...parts, "END:VTIMEZONE"];
  return vtzCache;
}

export function buildIcs(item: ItemRow, email: Pick<EmailRow, "subject" | "from_name" | "from_addr" | "summary">, uid: string): string {
  if (!item.date) throw new Error("item has no date");
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//the House//Mailbox//EN", "CALSCALE:GREGORIAN"];
  if (item.start_time) lines.push(...vtimezone());
  lines.push("BEGIN:VEVENT", `UID:${uid}`, `DTSTAMP:${utc(DateTime.now())}`);

  if (item.start_time) {
    const start = DateTime.fromISO(`${item.date}T${item.start_time}`, { zone: config.tz });
    let end = item.end_time
      ? DateTime.fromISO(`${item.end_date ?? item.date}T${item.end_time}`, { zone: config.tz })
      : start.plus({ hours: 1 });
    if (end <= start) end = start.plus({ hours: 1 });
    lines.push(`DTSTART;TZID=${config.tz}:${localStamp(start)}`, `DTEND;TZID=${config.tz}:${localStamp(end)}`);
  } else {
    const last = DateTime.fromISO(item.end_date ?? item.date).plus({ days: 1 }).toISODate()!;
    lines.push(`DTSTART;VALUE=DATE:${day(item.date)}`, `DTEND;VALUE=DATE:${day(last)}`, "TRANSP:TRANSPARENT");
  }

  const driver = item.driver_id ? (db.prepare("SELECT name FROM recipients WHERE id = ?").get(item.driver_id) as { name: string } | undefined) : undefined;
  const notes = [
    driver ? `${driver.name} is taking them.` : null,
    item.notes,
    item.amount ? `Amount: ${item.amount}` : null,
    "",
    `From: ${email.from_name || email.from_addr || "unknown"} — "${email.subject}"`,
    email.summary,
    "Added by Mailbox",
  ].filter((x) => x !== null && x !== undefined).join("\n");

  if (item.repeat_until) {
    const until = item.start_time
      ? utc(DateTime.fromISO(`${item.repeat_until}T23:59:59`, { zone: config.tz }))
      : day(item.repeat_until);
    lines.push(`RRULE:FREQ=WEEKLY;UNTIL=${until}`);
  }
  if (item.kind === "registration" && item.start_time) {
    lines.push("BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:Registration opens", "TRIGGER:-PT10M", "END:VALARM");
  }
  lines.push(`SUMMARY:${esc(eventTitle(item))}`, `DESCRIPTION:${esc(notes)}`);
  if (item.location) lines.push(`LOCATION:${esc(item.location)}`);
  lines.push("END:VEVENT", "END:VCALENDAR");
  return lines.map(fold).join("\r\n") + "\r\n";
}

export function newUid() {
  return `${crypto.randomUUID()}@mailbox.example.invalid`;
}

/** Create the event (or replace it, if the item already has one). Returns where it lives. */
export async function putEvent(item: ItemRow, email: EmailRow): Promise<{ uid: string; url: string; etag: string | null }> {
  const uid = item.cal_uid || newUid();
  const ics = buildIcs(item, email, uid);
  if (config.dryRun || !has.calendar()) {
    log("calendar", config.dryRun ? "DRY RUN" : "not set up", "—", eventTitle(item), item.date, item.start_time ?? "all day");
    return { uid, url: item.cal_url || "dry-run", etag: null };
  }
  const { client, calendar } = await connect();
  if (item.cal_url && item.cal_url !== "dry-run") {
    const res = await client.updateCalendarObject({ calendarObject: { url: item.cal_url, data: ics } });
    if (!res.ok) throw new Error(`calendar update failed: ${res.status} ${res.statusText}`);
    return { uid, url: item.cal_url, etag: res.headers.get("etag") };
  }
  const filename = `${uid.split("@")[0]}.ics`;
  const res = await client.createCalendarObject({ calendar, filename, iCalString: ics });
  if (!res.ok) throw new Error(`calendar write failed: ${res.status} ${res.statusText}`);
  const url = new URL(filename, calendar.url.endsWith("/") ? calendar.url : calendar.url + "/").toString();
  return { uid, url, etag: res.headers.get("etag") };
}

export async function deleteEvent(item: ItemRow) {
  if (!item.cal_url || item.cal_url === "dry-run") return;
  if (config.dryRun || !has.calendar()) {
    log("calendar", "DRY RUN delete", eventTitle(item));
    return;
  }
  const { client } = await connect();
  const res = await client.deleteCalendarObject({ calendarObject: { url: item.cal_url } });
  if (!res.ok && res.status !== 404) throw new Error(`calendar delete failed: ${res.status}`);
}
