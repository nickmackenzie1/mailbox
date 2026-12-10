import { createDAVClient, type DAVCalendar } from "tsdav";
import { DateTime } from "luxon";
import crypto from "node:crypto";
import { config, has } from "./config.js";
import type { ItemRow, EmailRow } from "./db.js";
import { log } from "./log.js";

type Client = Awaited<ReturnType<typeof createDAVClient>>;
let cached: { client: Client; calendar: DAVCalendar } | null = null;

async function connect() {
  if (cached) return cached;
  const client = await createDAVClient({
    serverUrl: config.caldav.url,
    credentials: { username: config.caldav.user, password: config.caldav.password },
    authMethod: "Basic",
    defaultAccountType: "caldav",
  });
  const calendars = await client.fetchCalendars();
  const want = config.caldav.calendar.toLowerCase();
  const calendar = calendars.find((c) => String(c.displayName ?? "").toLowerCase() === want);
  if (!calendar) {
    const names = calendars.map((c) => c.displayName).filter(Boolean).join(", ");
    throw new Error(`No calendar named "${config.caldav.calendar}". Found: ${names || "none"}`);
  }
  cached = { client, calendar };
  return cached;
}

export async function listCalendars(): Promise<string[]> {
  const client = await createDAVClient({
    serverUrl: config.caldav.url,
    credentials: { username: config.caldav.user, password: config.caldav.password },
    authMethod: "Basic",
    defaultAccountType: "caldav",
  });
  return (await client.fetchCalendars()).map((c) => String(c.displayName ?? "")).filter(Boolean);
}

const PREFIX: Record<string, string> = { deadline: "Due: ", form: "Form due: ", payment: "Pay: ", bring: "Bring: " };

export function eventTitle(item: Pick<ItemRow, "kind" | "title" | "kid">) {
  return `${item.kid ? item.kid + ": " : ""}${PREFIX[item.kind] ?? ""}${item.title}`;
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

export function buildIcs(item: ItemRow, email: Pick<EmailRow, "subject" | "from_name" | "from_addr" | "summary">, uid: string): string {
  if (!item.date) throw new Error("item has no date");
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//the House//Mailbox//EN", "CALSCALE:GREGORIAN", "BEGIN:VEVENT", `UID:${uid}`, `DTSTAMP:${utc(DateTime.now())}`];

  if (item.start_time) {
    const start = DateTime.fromISO(`${item.date}T${item.start_time}`, { zone: config.tz });
    let end = item.end_time
      ? DateTime.fromISO(`${item.end_date ?? item.date}T${item.end_time}`, { zone: config.tz })
      : start.plus({ hours: 1 });
    if (end <= start) end = start.plus({ hours: 1 });
    lines.push(`DTSTART:${utc(start)}`, `DTEND:${utc(end)}`);
  } else {
    const last = DateTime.fromISO(item.end_date ?? item.date).plus({ days: 1 }).toISODate()!;
    lines.push(`DTSTART;VALUE=DATE:${day(item.date)}`, `DTEND;VALUE=DATE:${day(last)}`, "TRANSP:TRANSPARENT");
  }

  const notes = [
    item.notes,
    item.amount ? `Amount: ${item.amount}` : null,
    "",
    `From: ${email.from_name || email.from_addr || "unknown"} — "${email.subject}"`,
    email.summary,
    "Added by Mailbox",
  ].filter((x) => x !== null && x !== undefined).join("\n");

  lines.push(`SUMMARY:${esc(eventTitle(item))}`, `DESCRIPTION:${esc(notes)}`);
  if (item.location) lines.push(`LOCATION:${esc(item.location)}`);
  lines.push("END:VEVENT", "END:VCALENDAR");
  return lines.map(fold).join("\r\n") + "\r\n";
}

export function newUid() {
  return `${crypto.randomUUID()}@mailbox.mackenzie.house`;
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
