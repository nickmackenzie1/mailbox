// Just enough iCalendar reading for school calendar feeds (all-day days off, timed evening events).
import { DateTime } from "luxon";
import { config } from "./config.js";

export type IcsEvent = {
  uid: string;
  title: string;
  date: string;            // YYYY-MM-DD (local)
  end_date: string | null; // inclusive last day, for multi-day all-day events
  start_time: string | null;
  end_time: string | null;
  location: string | null;
  url: string | null;
};

const unescape = (s: string) => s.replace(/\\n/gi, "\n").replace(/\\([,;\\])/g, "$1").trim();

function parseWhen(name: string, value: string): DateTime | null {
  const tz = name.match(/TZID=([^;:]+)/)?.[1];
  if (/^\d{8}$/.test(value)) return DateTime.fromFormat(value, "yyyyMMdd", { zone: config.tz });
  if (/^\d{8}T\d{6}Z$/.test(value)) return DateTime.fromFormat(value, "yyyyMMdd'T'HHmmss'Z'", { zone: "utc" }).setZone(config.tz);
  if (/^\d{8}T\d{6}$/.test(value)) return DateTime.fromFormat(value, "yyyyMMdd'T'HHmmss", { zone: tz ?? config.tz }).setZone(config.tz);
  return null;
}

export function parseIcs(text: string): IcsEvent[] {
  const lines = text.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
  const out: IcsEvent[] = [];
  let cur: Record<string, { name: string; value: string }> | null = null;
  for (const line of lines) {
    if (line === "BEGIN:VEVENT") cur = {};
    else if (line === "END:VEVENT" && cur) {
      const s = cur.DTSTART && parseWhen(cur.DTSTART.name, cur.DTSTART.value);
      if (s && cur.SUMMARY) {
        const allDay = /^\d{8}$/.test(cur.DTSTART.value);
        const e = cur.DTEND ? parseWhen(cur.DTEND.name, cur.DTEND.value) : null;
        // All-day DTEND is exclusive: a one-day event ends the next day.
        const lastDay = allDay && e ? e.minus({ days: 1 }) : e;
        const endDate = lastDay && lastDay.toISODate()! > s.toISODate()! ? lastDay.toISODate() : null;
        out.push({
          uid: cur.UID?.value ?? `${cur.SUMMARY.value}-${cur.DTSTART.value}`,
          title: unescape(cur.SUMMARY.value),
          date: s.toISODate()!,
          end_date: endDate,
          start_time: allDay ? null : s.toFormat("HH:mm"),
          end_time: allDay || !e || endDate ? null : e.toFormat("HH:mm") === s.toFormat("HH:mm") ? null : e.toFormat("HH:mm"),
          location: cur.LOCATION ? unescape(cur.LOCATION.value) : null,
          url: cur.URL ? unescape(cur.URL.value).replace(/\s+/g, "") : null,
        });
      }
      cur = null;
    } else if (cur) {
      const i = line.indexOf(":");
      if (i > 0) {
        const name = line.slice(0, i);
        const key = name.split(";")[0].toUpperCase();
        cur[key] = { name, value: line.slice(i + 1) };
      }
    }
  }
  return out;
}

const DAY_OFF = /\b(p\.?\s?a\.?\s?day|pd day|no classes|no school|winter break|spring break|march break|holiday|labour day|thanksgiving|family day|good friday|easter monday|victoria day|canada day|christmas|boxing day|new year)/i;
const SCHOOL_DAY_MARKER = /\b(first|last) day of school\b/i;

export function classify(e: IcsEvent): "day-off" | "first-last" | "other" {
  if (SCHOOL_DAY_MARKER.test(e.title)) return "first-last";
  if (!e.start_time && DAY_OFF.test(e.title)) return "day-off";
  return "other";
}

/** "P.A. Day - No Classes for Students" → "PA day". */
export function tidyTitle(title: string): string {
  return title
    .replace(/\s*-\s*no classes for students/i, "")
    .replace(/^p\.?\s?a\.?\s+day/i, "PA day")
    .replace(/\s+/g, " ")
    .trim();
}
