import { DateTime } from "luxon";
import { config } from "./config.js";
import { getSetting, setSetting } from "./db.js";
import { pollInbox } from "./mail.js";
import { ingest, retryWaiting } from "./pipeline.js";
import { flush, queue } from "./sms.js";
import { dailyDigest, weeklyDigest } from "./digest.js";
import { log, errMsg } from "./log.js";

let busy = false;
export const status = { lastPoll: null as string | null, lastError: null as string | null };

/** One pass: fetch new mail, retry anything waiting, send digests that are due, send queued texts. */
export async function tick() {
  if (busy) return;
  busy = true;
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
    digests();
    await flush();
  } catch (e) {
    log("scheduler", "tick failed:", errMsg(e));
  } finally {
    busy = false;
  }
}

/** Each digest is sent at most once per day/week: we remember the last date it went out. */
function digests(now = DateTime.now().setZone(config.tz)) {
  const today = now.toISODate()!;
  // Due from the set time until 3 hours after (so a restart late at night doesn't send a stale digest).
  const at = (hhmm: string) => {
    const [h, m] = hhmm.split(":").map(Number);
    const diff = now.hour * 60 + now.minute - ((h || 0) * 60 + (m || 0));
    return diff >= 0 && diff < 180;
  };
  const weeklyToday = getSetting("weekly_digest_on") === "1" && String(now.weekday) === getSetting("weekly_digest_day");

  // On the weekly digest's day the week-ahead text already covers tomorrow.
  if (!weeklyToday && getSetting("daily_digest_on") === "1" && at(getSetting("daily_digest_time")) && getSetting("last_daily") !== today) {
    setSetting("last_daily", today);
    const body = dailyDigest(now);
    if (body) queue("daily", body);
  }

  if (
    weeklyToday &&
    at(getSetting("weekly_digest_time")) &&
    getSetting("last_weekly") !== today
  ) {
    setSetting("last_weekly", today);
    const body = weeklyDigest(now);
    if (body) queue("weekly", body);
  }
}

export function start() {
  const every = Math.max(30, config.imap.pollSeconds) * 1000;
  setTimeout(tick, 3000);
  setInterval(tick, every);
  log("scheduler", `checking every ${every / 1000}s`);
}
