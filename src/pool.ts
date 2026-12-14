// Pool: keep the township's drop-in swim schedule on its own iCloud calendar ("Pool").
// The schedule is published as a picture of a table that changes every season, so:
//   1. check the drop-in page daily for the current schedule file,
//   2. when it changes, read it locally (PDF if there is one, else the image),
//   3. write the family swims as weekly repeating events until the season ends.
import { extractText, getDocumentProxy } from "unpdf";
import crypto from "node:crypto";
import { DateTime } from "luxon";
import { config, has } from "./config.js";
import { db, getSetting, setSetting } from "./db.js";
import { putIcs, deleteUrl, icsText, icsFold } from "./calendar.js";
import { log, errMsg } from "./log.js";

db.exec(`
CREATE TABLE IF NOT EXISTS pool_sessions (
  id INTEGER PRIMARY KEY,
  weekday INTEGER NOT NULL,      -- 1 = Monday … 7 = Sunday
  start_time TEXT NOT NULL,      -- HH:MM
  end_time TEXT NOT NULL,
  type TEXT NOT NULL,            -- as printed, e.g. "Public Swim", "Parent & Tot Swim"
  pool TEXT,
  note TEXT,
  season_start TEXT NOT NULL,
  season_end TEXT NOT NULL,
  on_calendar INTEGER NOT NULL DEFAULT 0,
  cal_uid TEXT,
  cal_url TEXT
);
`);

export type PoolSession = {
  id: number; weekday: number; start_time: string; end_time: string; type: string; pool: string | null; note: string | null;
  season_start: string; season_end: string; on_calendar: number; cal_uid: string | null; cal_url: string | null;
};

type Read = {
  season_start: string;
  season_end: string;
  closed_dates: string[];
  sessions: { weekday: number; start_time: string; end_time: string; type: string; pool: string | null; note: string | null }[];
};

const SCHEMA = {
  type: "object",
  required: ["season_start", "season_end", "closed_dates", "sessions"],
  properties: {
    season_start: { type: "string", description: "First day this schedule applies, YYYY-MM-DD." },
    season_end: { type: "string", description: "Last day this schedule applies, YYYY-MM-DD." },
    closed_dates: { type: "array", items: { type: "string" }, description: "Dates the pool is closed (holidays), YYYY-MM-DD." },
    sessions: {
      type: "array",
      description: "Every session in the weekly grid, one entry per day it runs.",
      items: {
        type: "object",
        required: ["weekday", "start_time", "end_time", "type", "pool", "note"],
        properties: {
          weekday: { type: "integer", description: "1 = Monday … 7 = Sunday, from the column the session is in." },
          start_time: { type: "string", description: "HH:MM, 24-hour." },
          end_time: { type: "string", description: "HH:MM, 24-hour." },
          type: { type: "string", description: "The session name exactly as printed, e.g. 'Public Swim', 'Parent & Tot Swim', 'Lane Swim', 'Older Adult Leisure Swim'." },
          pool: { type: ["string", "null"], description: "Which pool, if printed (e.g. 'Savage Family Leisure Pool')." },
          note: { type: ["string", "null"], description: "Anything printed with it, e.g. 'Toonie swim', '4 lanes', 'Women's only'." },
        },
      },
    },
  },
};

/** Find the schedule file and the season label on the drop-in page. */
export function findSchedule(html: string, pageUrl: string) {
  const abs = (u: string) => new URL(u.replace(/&amp;/g, "&"), pageUrl).toString();
  const files = [...html.matchAll(/(?:src|href)="([^"]*schedule[^"]*\.(pdf|jpe?g|png|webp)[^"]*)"/gi)].map((m) => ({ url: abs(m[1]), kind: m[2].toLowerCase() }));
  const pdf = files.find((f) => f.kind === "pdf");
  const image = files.find((f) => f.kind !== "pdf");
  const tabs = [...html.matchAll(/role="tab"[^>]*>\s*([^<]{3,80}?)\s*</g)].map((m) => m[1].trim()).filter((t) => /\d/.test(t));
  const register = html.match(/href="(https:\/\/[^"]*perfectmind\.com[^"]*)"/)?.[1]?.replace(/&amp;/g, "&") ?? null;
  return { pdf: pdf?.url ?? null, image: image?.url ?? null, season: tabs[0] ?? null, register };
}

async function readSchedule(file: { url: string; data: Buffer; kind: "pdf" | "image"; mediaType: string }, season: string | null): Promise<Read> {
  let content = "Read the weekly swim schedule. Match each session to its weekday column. Return only explicitly supported dates and times. Today: "+DateTime.now().setZone(config.tz).toISODate()+". Season label: "+(season ?? "unknown");
  let images: string[] | undefined;
  if (file.kind === "pdf") {
    const doc = await getDocumentProxy(new Uint8Array(file.data));
    const extracted = await extractText(doc,{mergePages:true});
    if (extracted.text.trim().length < 200) throw new Error("PDF needs local OCR; use the schedule image instead");
    content += "\nPDF text (verify weekday associations; do not guess):\n"+extracted.text;
  } else images = [file.data.toString("base64")];
  const res = await fetch(new URL("/api/chat",config.ollama.url),{method:"POST",headers:{"Content-Type":"application/json"},signal:AbortSignal.timeout(600000),body:JSON.stringify({model:images ? (process.env.OLLAMA_VISION_MODEL || config.ollama.model) : config.ollama.model,stream:false,think:false,format:SCHEMA,options:{temperature:0,num_ctx:config.ollama.numCtx},messages:[{role:"user",content,images}]})});
  if(!res.ok) throw new Error("Local schedule reader HTTP "+res.status);
  const json = await res.json() as {message?:{content?:string}};
  const r = JSON.parse(json.message?.content ?? "") as Read;
  const ok = /^\d{4}-\d{2}-\d{2}$/;
  if (!ok.test(r.season_start) || !ok.test(r.season_end)) throw new Error("couldn't tell what dates the schedule covers");
  return {
    ...r,
    closed_dates: (r.closed_dates ?? []).filter((d) => ok.test(d)),
    sessions: (r.sessions ?? []).filter((x) => x.weekday >= 1 && x.weekday <= 7 && /^\d{2}:\d{2}$/.test(x.start_time) && /^\d{2}:\d{2}$/.test(x.end_time)),
  };
}

/** Is this session one the family wants? Matched against the comma list in pool_types. */
export function wanted(type: string, note: string | null): boolean {
  const t = `${type} ${note ?? ""}`.toLowerCase();
  if (/older adult|55\+|lane|aquafit|stroke|women'?s only/.test(t)) return false;
  const picks = getSetting("pool_types").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
  return picks.some((p) => t.includes(p));
}

const PLACE = "";

function sessionIcs(s: Omit<PoolSession, "id" | "on_calendar" | "cal_url">, uid: string, closed: string[], register: string | null): string | null {
  const today = DateTime.now().setZone(config.tz).startOf("day");
  let first = DateTime.fromISO(s.season_start, { zone: config.tz });
  if (first < today) first = today;
  while (first.weekday !== s.weekday) first = first.plus({ days: 1 });
  if (first.toISODate()! > s.season_end) return null; // season over
  const start = DateTime.fromISO(`${first.toISODate()}T${s.start_time}`, { zone: config.tz });
  let end = DateTime.fromISO(`${first.toISODate()}T${s.end_time}`, { zone: config.tz });
  if (end <= start) end = start.plus({ hours: 1 });
  const utc = (d: DateTime) => d.toUTC().toFormat("yyyyMMdd'T'HHmmss'Z'");
  const until = utc(DateTime.fromISO(`${s.season_end}T23:59:59`, { zone: config.tz }));
  const exdates = closed
    .map((d) => DateTime.fromISO(`${d}T${s.start_time}`, { zone: config.tz }))
    .filter((d) => d.weekday === s.weekday && d >= start)
    .map(utc);
  const notes = [
    s.note,
    s.pool,
    "Pre-register up to a week ahead (residents)" + (register ? `: ${register}` : "."),
    "Schedule can change — check the recreation provider's website before going.",
    "Added by Mailbox from the township's drop-in schedule",
  ].filter(Boolean).join("\n");
  const title = s.type.replace(/\bswims?\b/i, "swim").replace(/^(.)/, (c) => c.toUpperCase());
  const lines = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//the House//Mailbox//EN", "CALSCALE:GREGORIAN", "BEGIN:VEVENT",
    `UID:${uid}`, `DTSTAMP:${utc(DateTime.now())}`, `DTSTART:${utc(start)}`, `DTEND:${utc(end)}`,
    `RRULE:FREQ=WEEKLY;UNTIL=${until}`,
    ...(exdates.length ? [`EXDATE:${exdates.join(",")}`] : []),
    `SUMMARY:${icsText(title + (s.note && /toonie|sensory/i.test(s.note) ? ` (${s.note})` : ""))}`,
    `LOCATION:${icsText(s.pool || PLACE)}`,
    `DESCRIPTION:${icsText(notes)}`,
    "TRANSP:TRANSPARENT",
    "END:VEVENT", "END:VCALENDAR",
  ];
  return lines.map(icsFold).join("\r\n") + "\r\n";
}

/** Replace what's on the Pool calendar with this schedule. */
export async function applySchedule(r: Read, register: string | null) {
  const cal = getSetting("pool_calendar") || "Pool";
  const old = db.prepare("SELECT * FROM pool_sessions").all() as PoolSession[];
  for (const o of old) await deleteUrl(cal, o.cal_url ?? "").catch((e) => log("pool", "couldn't remove old session:", errMsg(e)));
  db.prepare("DELETE FROM pool_sessions").run();

  let added = 0;
  const insert = db.prepare(
    "INSERT INTO pool_sessions (weekday, start_time, end_time, type, pool, note, season_start, season_end, on_calendar, cal_uid, cal_url) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  for (const s of r.sessions) {
    const row = { ...s, season_start: r.season_start, season_end: r.season_end, cal_uid: null as string | null };
    let url: string | null = null;
    let uid: string | null = null;
    if (wanted(s.type, s.note)) {
      uid = `pool-${crypto.randomUUID()}@mailbox.example.invalid`;
      const ics = sessionIcs(row, uid, r.closed_dates, register);
      if (ics) {
        url = await putIcs(cal, uid, ics);
        added++;
      }
    }
    insert.run(s.weekday, s.start_time, s.end_time, s.type, s.pool, s.note, r.season_start, r.season_end, url ? 1 : 0, uid, url);
  }
  return { added, total: r.sessions.length, season: `${r.season_start} to ${r.season_end}` };
}

/** Check the page; if the schedule file changed (or `force`), read it and update the Pool calendar. */
export async function syncPool(force = false) {
  const page = getSetting("pool_page_url");
  if (!page) return null;
  const pageResponse = await fetch(page, { signal: AbortSignal.timeout(30_000) });
  if (!pageResponse.ok) throw new Error(`pool page said ${pageResponse.status}`);
  const html = await pageResponse.text();
  const found = findSchedule(html, page);
  const fileUrl = found.pdf ?? found.image;
  if (!fileUrl) throw new Error("couldn't find a schedule on the page");
  setSetting("pool_last_check", new Date().toISOString());


  const res = await fetch(fileUrl, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`schedule file said ${res.status}`);
  const data = Buffer.from(await res.arrayBuffer());
  if (!data.length || data.length > 20 * 1024 * 1024) throw new Error("Invalid schedule file size");
  if (found.pdf && data.subarray(0,5).toString() !== "%PDF-") throw new Error("Schedule link did not return a PDF");
  const hash = crypto.createHash("sha256").update(data).digest("hex");
  if (!force && hash === getSetting("pool_file_hash")) {
    setSetting("pool_file", fileUrl);
    setSetting("pool_register", found.register ?? "");
    return { unchanged: true, season: found.season };
  }
  const kind = found.pdf ? "pdf" : "image";
  const r = await readSchedule({ url: fileUrl, data, kind, mediaType: res.headers.get("content-type") || "image/jpeg" }, found.season);
  if (!r.sessions.length || !DateTime.fromISO(r.season_start).isValid || !DateTime.fromISO(r.season_end).isValid || r.season_end < r.season_start) throw new Error("Invalid or empty local schedule; existing calendar retained");
  const out = await applySchedule(r, found.register);
  setSetting("pool_file", fileUrl);
  setSetting("pool_file_hash", hash);
  setSetting("pool_register", found.register ?? "");
  log("pool", `schedule ${out.season}: ${out.added} family swims on the calendar (of ${out.total} sessions)`);
  return out;
}

/** Read a schedule picture/PDF you upload (another pool, or if the page changes shape). */
export async function syncPoolFromUpload(data: Buffer, mediaType: string) {
  const kind = mediaType.includes("pdf") ? "pdf" : "image";
  const r = await readSchedule({ url: "upload", data, kind, mediaType }, null);
  return applySchedule(r, getSetting("pool_register") || null);
}

/** Upcoming family swims as text, for answering "when's public swim Saturday?" by text. */
export function poolContext(days = 10): string {
  const rows = db.prepare("SELECT * FROM pool_sessions WHERE on_calendar = 1 ORDER BY weekday, start_time").all() as PoolSession[];
  if (!rows.length) return "";
  const today = DateTime.now().setZone(config.tz).startOf("day");
  const out: string[] = [];
  for (let i = 0; i < days; i++) {
    const d = today.plus({ days: i });
    for (const r of rows) {
      if (r.weekday === d.weekday && d.toISODate()! >= r.season_start && d.toISODate()! <= r.season_end) {
        out.push(`${d.toISODate()} ${r.start_time}-${r.end_time} ${r.type}${r.note ? ` (${r.note})` : ""} at the pool`);
      }
    }
  }
  return out.join("\n");
}
