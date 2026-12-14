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

/** Send whatever is waiting, unless it's quiet hours (tests always go). */
export async function flush() {
  const waiting = db.prepare("SELECT * FROM messages WHERE status = 'queued' ORDER BY id").all() as {
    id: number; kind: Kind; body: string; urgent: number; to_phone: string | null;
  }[];
  if (!waiting.length) return;
  const quiet = inQuietHours();
  const early = urgentAllowed();
  for (const m of waiting) {
    if (quiet && (m.kind === "alert" || m.kind === "registration") && !(m.urgent && early)) continue;
    const col = ["alert", "registration", "test"].includes(m.kind) ? "alerts" : "digests";
    const people = m.to_phone
      ? ([{ name: "you", phone: m.to_phone }] as Recipient[])
      : (db.prepare(`SELECT * FROM recipients WHERE ${col} = 1`).all() as Recipient[]);
    const push = !m.to_phone && m.kind !== "reply" && pushCount() ? await sendPush(m.body) : {sent:0,failed:0};
    if (!config.dryRun && !has.sms() && (push.sent || push.failed)) {
      db.prepare("UPDATE messages SET status=?, error=?, sent_at=datetime('now') WHERE id=?").run(push.sent ? "sent" : "failed", push.failed ? `${push.failed} push deliveries failed` : null,m.id);
      continue;
    }
    if (config.dryRun || !has.sms()) {
      log("sms", config.dryRun ? "DRY RUN" : "not set up", `→ ${people.length} recipient(s); ${m.kind}`);
      db.prepare("UPDATE messages SET status = 'dry-run', sent_at = datetime('now') WHERE id = ?").run(m.id);
      continue;
    }
    const errors: string[] = [];
    for (const p of people) {
      try {
        await twilioSend(p.phone, m.body);
      } catch (e) {
        errors.push(`${p.name}: ${errMsg(e)}`);
      }
    }
    db.prepare("UPDATE messages SET status = ?, error = ?, sent_at = datetime('now') WHERE id = ?").run(
      errors.length && errors.length === people.length ? "failed" : "sent",
      errors.join("; ") || null,
      m.id,
    );
    if (errors.length) log("sms", "send problems:", errors.join("; "));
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
