import { sendPush, pushCount } from "./push.js";
import { DateTime } from "luxon";
import { config, has } from "./config.js";
import { db, getSetting, type Recipient } from "./db.js";
import { log, errMsg } from "./log.js";

type Kind = "alert" | "daily" | "weekly" | "morning" | "registration" | "reply" | "test";

async function twilioSend(to: string, body: string): Promise<string> {
  const { accountSid, authToken, from } = config.twilio;
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`, {
    method: "POST",
    signal: AbortSignal.timeout(15000),
    headers: {
      Authorization: "Basic " + Buffer.from(`${accountSid}:${authToken}`).toString("base64"),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ To: to, From: from, Body: body }),
  });
  const json = (await res.json().catch(() => ({}))) as { sid?: string; message?: string };
  if (!res.ok) throw new Error(json.message || `Twilio said ${res.status}`);
  return json.sid ?? "";
}

function minutes(hhmm: string) {
  const [h, m] = hhmm.split(":").map(Number);
  return (h || 0) * 60 + (m || 0);
}

export function inQuietHours(now = DateTime.now().setZone(config.tz)): boolean {
  const start = minutes(getSetting("quiet_start"));
  const end = minutes(getSetting("quiet_end"));
  const t = now.hour * 60 + now.minute;
  if (start === end) return false;
  return start < end ? t >= start && t < end : t >= start || t < end;
}

/** Urgent alerts (bus cancellations, closures) may go out early in the morning, from `urgent_from`. */
export function urgentAllowed(now = DateTime.now().setZone(config.tz)): boolean {
  const t = now.hour * 60 + now.minute;
  return t >= minutes(getSetting("urgent_from")) && t < minutes(getSetting("quiet_end"));
}

/** Queue a text. Alerts wait out quiet hours; digests are already scheduled for a sensible time. */
export function queue(kind: Kind, body: string, emailId: number | null = null, opts: { urgent?: boolean; to?: string } = {}) {
  db.prepare("INSERT INTO messages (kind, body, email_id, urgent, to_phone) VALUES (?, ?, ?, ?, ?)").run(
    kind, body, emailId, opts.urgent ? 1 : 0, opts.to ?? null,
  );
}

/** Waits before retrying a failed send: 2, 5, 10, then 20 minutes. Then it's marked failed. */
const RETRY_MINUTES = [2, 5, 10, 20];

type Queued = { id: number; kind: Kind; body: string; urgent: number; to_phone: string | null; retries: number; email_id: number | null };

/** A send didn't get through: try again later, or give up after the last retry. */
function retryLater(m: Queued, error: string) {
  if (m.retries < RETRY_MINUTES.length) {
    const next = new Date(Date.now() + RETRY_MINUTES[m.retries] * 60_000).toISOString();
    db.prepare("UPDATE messages SET retries = retries + 1, next_try_at = ?, error = ? WHERE id = ?").run(next, error, m.id);
    log("sms", `send failed, retry ${m.retries + 1} of ${RETRY_MINUTES.length} in ${RETRY_MINUTES[m.retries]} min`);
  } else {
    db.prepare("UPDATE messages SET status = 'failed', error = ?, sent_at = datetime('now') WHERE id = ?").run(error, m.id);
    log("sms", "gave up after retries");
  }
}

/** Send whatever is waiting, unless it's quiet hours (tests always go). Failed sends are retried. */
export async function flush() {
  const now = new Date().toISOString();
  const waiting = db
    .prepare("SELECT * FROM messages WHERE status = 'queued' AND (next_try_at IS NULL OR next_try_at <= ?) ORDER BY id")
    .all(now) as Queued[];
  if (!waiting.length) return;
  const quiet = inQuietHours();
  const early = urgentAllowed();
  for (const m of waiting) {
    if (quiet && (m.kind === "alert" || m.kind === "registration") && !(m.urgent && early)) continue;
    const col = ["alert", "registration", "test"].includes(m.kind) ? "alerts" : "digests";
    const people = m.to_phone
      ? ([{ name: "you", phone: m.to_phone }] as Recipient[])
      : (db.prepare(`SELECT * FROM recipients WHERE ${col} = 1`).all() as Recipient[]);

    if (config.dryRun) {
      log("sms", "DRY RUN", `→ ${people.length} recipient(s); ${m.kind}`);
      db.prepare("UPDATE messages SET status = 'dry-run', sent_at = datetime('now') WHERE id = ?").run(m.id);
      continue;
    }

    // Phone notifications go once, on the first try; texts are the channel that gets retried.
    const push = !m.to_phone && m.kind !== "reply" && m.retries === 0 && pushCount() ? await sendPush(m.body) : { sent: 0, failed: 0 };

    if (!has.sms()) {
      if (push.sent) {
        db.prepare("UPDATE messages SET status = 'sent', error = ?, sent_at = datetime('now') WHERE id = ?").run(push.failed ? `${push.failed} push deliveries failed` : null, m.id);
      } else if (push.failed) {
        // Push-only setup and every device failed: retry the push.
        const again = m.retries > 0 ? await sendPush(m.body) : push;
        if (again.sent) db.prepare("UPDATE messages SET status = 'sent', sent_at = datetime('now') WHERE id = ?").run(m.id);
        else retryLater(m, `${again.failed} push deliveries failed`);
      } else {
        log("sms", "not set up", `→ ${people.length} recipient(s); ${m.kind}`);
        db.prepare("UPDATE messages SET status = 'dry-run', sent_at = datetime('now') WHERE id = ?").run(m.id);
      }
      continue;
    }

    const failed: { p: Recipient; error: string }[] = [];
    for (const p of people) {
      try {
        await twilioSend(p.phone, m.body);
      } catch (e) {
        failed.push({ p, error: errMsg(e) });
      }
    }
    const summary = failed.map((f) => `${f.p.name}: ${f.error}`).join("; ");
    if (!failed.length) {
      db.prepare("UPDATE messages SET status = 'sent', error = NULL, sent_at = datetime('now') WHERE id = ?").run(m.id);
    } else if (failed.length === people.length) {
      retryLater(m, summary);
    } else {
      // Some got it: mark this one sent, and retry just the people who didn't.
      db.prepare("UPDATE messages SET status = 'sent', error = ?, sent_at = datetime('now') WHERE id = ?").run(summary, m.id);
      for (const f of failed) {
        db.prepare(
          "INSERT INTO messages (kind, body, email_id, urgent, to_phone, retries, next_try_at, error) VALUES (?, ?, ?, ?, ?, 1, ?, ?)",
        ).run(m.kind, m.body, m.email_id, m.urgent, f.p.phone, new Date(Date.now() + RETRY_MINUTES[0] * 60_000).toISOString(), f.error);
      }
      log("sms", `${failed.length} of ${people.length} didn't get it; retrying them`);
    }
  }
}

/** Texts people sent back to the Mailbox number since `since` (ISO). */
export async function fetchInbound(since: string): Promise<{ sid: string; from: string; body: string; date: string }[]> {
  if (!has.sms()) return [];
  const { accountSid, authToken, from } = config.twilio;
  const url = new URL(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`);
  url.searchParams.set("To", from);
  url.searchParams.set("DateSent>", since.slice(0, 10));
  url.searchParams.set("PageSize", "50");
  const res = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { Authorization: "Basic " + Buffer.from(`${accountSid}:${authToken}`).toString("base64") } });
  if (!res.ok) throw new Error(`Twilio said ${res.status}`);
  const json = (await res.json()) as { messages?: { sid: string; from: string; body: string; date_sent: string; direction: string }[] };
  return (json.messages ?? [])
    .filter((m) => m.direction === "inbound" && new Date(m.date_sent).toISOString() > since)
    .map((m) => ({ sid: m.sid, from: m.from, body: m.body, date: new Date(m.date_sent).toISOString() }));
}
