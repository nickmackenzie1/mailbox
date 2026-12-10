import { DateTime } from "luxon";
import { config, has } from "./config.js";
import { db, getSetting, type Recipient } from "./db.js";
import { log, errMsg } from "./log.js";

type Kind = "alert" | "daily" | "weekly" | "test";

async function twilioSend(to: string, body: string): Promise<string> {
  const { accountSid, authToken, from } = config.twilio;
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`, {
    method: "POST",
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

/** Queue a text. Alerts wait out quiet hours; digests are already scheduled for a sensible time. */
export function queue(kind: Kind, body: string, emailId: number | null = null) {
  db.prepare("INSERT INTO messages (kind, body, email_id) VALUES (?, ?, ?)").run(kind, body, emailId);
}

/** Send whatever is waiting, unless it's quiet hours (tests always go). */
export async function flush() {
  const waiting = db.prepare("SELECT * FROM messages WHERE status = 'queued' ORDER BY id").all() as { id: number; kind: Kind; body: string }[];
  if (!waiting.length) return;
  const quiet = inQuietHours();
  for (const m of waiting) {
    if (quiet && m.kind === "alert") continue;
    const col = m.kind === "alert" || m.kind === "test" ? "alerts" : "digests";
    const people = db.prepare(`SELECT * FROM recipients WHERE ${col} = 1`).all() as Recipient[];
    if (config.dryRun || !has.sms()) {
      log("sms", config.dryRun ? "DRY RUN" : "not set up", `→ ${people.map((p) => p.name).join(", ") || "nobody"}:`, m.body);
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
