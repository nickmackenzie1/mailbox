import { DateTime } from "luxon";
import { config } from "./config.js";
import { db, getSetting, setSetting, type ItemRow } from "./db.js";
import { pollInbox } from "./mail.js";
import { ingest, retryWaiting } from "./pipeline.js";
import { flush, queue } from "./sms.js";
import { dailyDigest, weeklyDigest, morningText } from "./digest.js";
import { pollReplies } from "./replies.js";
import { eventTitle } from "./calendar.js";
import { syncSchoolFeed } from "./schoolyear.js";
import { syncNews } from "./news-sync.js";
import { syncPool } from "./pool.js";
import { nightlyBackup } from "./backup.js";
import { log, errMsg } from "./log.js";

let mailBusy = false;
let minuteBusy = false;
export const status = { lastPoll: null as string | null, lastError: null as string | null, lastReplyError: null as string | null };

/** Fetch new mail and retry anything waiting. Runs every POLL_SECONDS. */
export async function tick() {
  if (mailBusy) return;
  mailBusy = true;
  try {
    try {
      const n = await pollInbox(async (mail) => {
        await ingest(mail);
      });
      status.lastPoll = new Date().toISOString();
      status.lastError = null;
      if (n) log("scheduler", `${n} new email(s)`);
    } catch (e) {
      status.lastError = errMsg(e);
      log("scheduler", "inbox check failed:", errMsg(e));
    }
    await retryWaiting();
    await minute();
  } finally {
    mailBusy = false;
  }
}

/** Texts: replies, digests, morning text, registration alerts, then send what's queued. Runs every minute. */
export async function minute() {
  if (minuteBusy) return;
  minuteBusy = true;
  try {
    try {
      await pollReplies();
      status.lastReplyError = null;
    } catch (e) {
      status.lastReplyError = errMsg(e);
      log("replies", "check failed:", errMsg(e));
    }
    scheduled();
    registrations();
    await schoolFeed();
    await poolSchedule();
    await nightlyBackup();
    await flush();
  } catch (e) {
    log("scheduler", "minute failed:", errMsg(e));
  } finally {
    minuteBusy = false;
  }
}

/** Each scheduled text goes out at most once per day: we remember the last date it went out. */
function scheduled(now = DateTime.now().setZone(config.tz)) {
  const today = now.toISODate()!;
  // Due from the set time until 3 hours after (so a restart late at night doesn't send a stale text).
  const at = (hhmm: string) => {
    const [h, m] = hhmm.split(":").map(Number);
    const diff = now.hour * 60 + now.minute - ((h || 0) * 60 + (m || 0));
    return diff >= 0 && diff < 180;
  };
  const once = (key: string, on: string, time: string, make: () => string | null, kind: "daily" | "weekly" | "morning") => {
    if (getSetting(on) !== "1" || !at(getSetting(time)) || getSetting(key) === today) return;
    setSetting(key, today);
    const body = make();
    if (body) queue(kind, body);
  };

  const weeklyToday = getSetting("weekly_digest_on") === "1" && String(now.weekday) === getSetting("weekly_digest_day");
  once("last_morning", "morning_text_on", "morning_text_time", () => morningText(now), "morning");
  if (weeklyToday) once("last_weekly", "weekly_digest_on", "weekly_digest_time", () => weeklyDigest(now), "weekly");
  // On the weekly digest's day the week-ahead text already covers tomorrow — unless something's not done.
  once("last_daily", "daily_digest_on", "daily_digest_time", () => {
    const body = dailyDigest(now);
    return weeklyToday && body && !body.includes("Not done yet") ? null : body;
  }, "daily");
}

/** Re-read the school's calendar feed about once a day. */
async function schoolFeed() {
  if (!getSetting("school_feed_url")) return;
  const last = getSetting("last_feed_sync");
  if (last && Date.now() - new Date(last).getTime() < 20 * 3600_000) return;
  try {
    const r = await syncSchoolFeed();
    setSetting("last_feed_error", "");
    if (r && (r.added || r.moved || r.toCheck)) log("school", `calendar: ${r.added} added, ${r.moved} moved, ${r.toCheck} to check`);
  } catch (e) {
    // Try again in about an hour rather than every minute.
    setSetting("last_feed_sync", new Date(Date.now() - 19 * 3600_000).toISOString());
    setSetting("last_feed_error", errMsg(e));
    log("school", "calendar sync failed:", errMsg(e));
  }
}

/** Look at the drop-in swim page about once a day; re-read the schedule only when it changes. */
async function poolSchedule() {
  if (getSetting("pool_on") !== "1") return;
  const last = getSetting("pool_last_check");
  if (last && Date.now() - new Date(last).getTime() < 20 * 3600_000) return;
  try {
    await syncPool();
    setSetting("pool_error", "");
  } catch (e) {
    setSetting("pool_last_check", new Date(Date.now() - 19 * 3600_000).toISOString()); // retry in ~1h
    setSetting("pool_error", errMsg(e));
    log("pool", "schedule check failed:", errMsg(e));
  }
}

/** "Registration opens in 10 min" texts. */
function registrations(now = DateTime.now().setZone(config.tz)) {
  const lead = Number(getSetting("registration_lead_minutes")) || 10;
  const rows = db
    .prepare("SELECT * FROM items WHERE kind = 'registration' AND status = 'added' AND reg_alerted_at IS NULL AND start_time IS NOT NULL AND date = ?")
    .all(now.toISODate()) as ItemRow[];
  for (const r of rows) {
    const opens = DateTime.fromISO(`${r.date}T${r.start_time}`, { zone: config.tz });
    const mins = opens.diff(now, "minutes").minutes;
    if (mins <= lead && mins > -30) {
      db.prepare("UPDATE items SET reg_alerted_at = datetime('now') WHERE id = ?").run(r.id);
      const when = mins > 1 ? `in ${Math.round(mins)} min` : "now";
      queue("registration", `${eventTitle(r)} — opens ${when} (${opens.toFormat("h:mm a")}).${r.notes ? "\n" + r.notes : ""}`, r.email_id, { urgent: true });
    }
  }
}

export function start() {
  const every = Math.max(30, config.imap.pollSeconds) * 1000;
  setTimeout(tick, 3000);
  setInterval(tick, every);
  setInterval(minute, 60_000);
  setTimeout(() => void syncNews(), 15000);
  setInterval(() => void syncNews(), 60_000);
  log("scheduler", `checking mail every ${every / 1000}s, texts every minute`);
}
