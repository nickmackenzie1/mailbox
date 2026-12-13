import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { config } from "./config.js";
import { db, getSetting, setSetting, type ItemRow, type EmailRow } from "./db.js";
import { parseIcs, classify, tidyTitle } from "./ics.js";
import { putEvent } from "./calendar.js";
import { DateTime } from "luxon";
import { approve } from "./pipeline.js";
import { errMsg } from "./log.js";

/** A minimal RFC822 message, so uploads go through the same path (and can be re-read) like any email. */
export function buildRawEmail(opts: { subject: string; text: string; attachment?: { filename: string; contentType: string; data: Buffer } }): Buffer {
  const boundary = "mb-" + crypto.randomBytes(8).toString("hex");
  const head = [
    "From: Mailbox <mailbox@example.invalid>",
    `Subject: ${opts.subject}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@mailbox.example.invalid>`,
    "MIME-Version: 1.0",
  ];
  if (!opts.attachment) return Buffer.from([...head, "Content-Type: text/plain; charset=utf-8", "", opts.text, ""].join("\r\n"));
  const b64 = opts.attachment.data.toString("base64").replace(/.{76}/g, "$&\r\n");
  return Buffer.from(
    [
      ...head,
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      "",
      `--${boundary}`,
      "Content-Type: text/plain; charset=utf-8",
      "",
      opts.text,
      `--${boundary}`,
      `Content-Type: ${opts.attachment.contentType}; name="${opts.attachment.filename}"`,
      "Content-Transfer-Encoding: base64",
      `Content-Disposition: attachment; filename="${opts.attachment.filename}"`,
      "",
      b64,
      `--${boundary}--`,
      "",
    ].join("\r\n"),
  );
}

type Seed = { name: string; source: string; days: { date: string; end_date?: string; title: string; no_school: boolean }[] };

/** Put a known school year straight on the calendar (no AI needed). Safe to run twice. */
export async function loadSchoolYearSeed(seed: Seed) {
  const text = `${seed.name}\nFrom ${seed.source}\n\n` + seed.days.map((d) => `${d.date}${d.end_date ? " to " + d.end_date : ""}: ${d.title}${d.no_school ? " (no school)" : ""}`).join("\n");
  let email = db.prepare("SELECT id FROM emails WHERE source = 'school-year' AND subject = ?").get(seed.name) as { id: number } | undefined;
  if (!email) {
    const info = db
      .prepare("INSERT INTO emails (message_id, from_name, from_addr, subject, received_at, body_text, summary, status, relevant, category, urgency, engine, engine_note, source) VALUES (?, 'School board', NULL, ?, datetime('now'), ?, ?, 'processed', 1, 'school', 'none', 'built-in', ?, 'school-year')")
      .run(`seed-${seed.name}`, seed.name, text, `${seed.days.filter((d) => d.no_school).length} days off and the first/last day of school.`, `loaded from ${seed.source}`);
    email = { id: Number(info.lastInsertRowid) };
    fs.mkdirSync(path.join(config.dataDir, "raw"), { recursive: true });
    fs.writeFileSync(path.join(config.dataDir, "raw", `${email.id}.eml`), buildRawEmail({ subject: seed.name, text }));
  }
  let added = 0;
  const errors: string[] = [];
  const today = new Date().toISOString().slice(0, 10);
  for (const d of seed.days) {
    if ((d.end_date ?? d.date) < today) continue; // already happened
    // Already on the calendar (from the school's feed or an email)? Skip it.
    const covered = db
      .prepare("SELECT id FROM items WHERE status = 'added' AND date = ? AND no_school = ? AND email_id != ?")
      .get(d.date, d.no_school ? 1 : 0, email.id);
    if (covered) continue;
    const exists = db.prepare("SELECT id, status FROM items WHERE email_id = ? AND date = ? AND title = ?").get(email.id, d.date, d.title) as { id: number; status: string } | undefined;
    if (exists?.status === "added") continue;
    const itemId = exists?.id ?? Number(
      db.prepare("INSERT INTO items (email_id, kind, title, date, end_date, no_school, confidence, status) VALUES (?, 'event', ?, ?, ?, ?, 1, 'pending')")
        .run(email.id, d.title, d.date, d.end_date ?? null, d.no_school ? 1 : 0).lastInsertRowid,
    );
    try {
      await approve(itemId);
      added++;
    } catch (e) {
      errors.push(`${d.title} ${d.date}: ${errMsg(e)}`);
    }
  }
  return { added, errors };
}

// ─── School calendar feeds (.ics file or the webcal:// Subscribe link) ─────────


function feedEmail(name: string, source: string): number {
  const row = db.prepare("SELECT id FROM emails WHERE source = 'school-year' AND subject = ?").get(name) as { id: number } | undefined;
  if (row) return row.id;
  const text = `School calendar from ${source}`;
  const id = Number(
    db.prepare("INSERT INTO emails (message_id, from_name, subject, received_at, body_text, summary, status, relevant, category, urgency, engine, engine_note, source) VALUES (?, 'School calendar', ?, datetime('now'), ?, ?, 'processed', 1, 'school', 'none', 'built-in', ?, 'school-year')")
      .run(`feed-${name}`, name, text, "Days off and school events from the school's own calendar.", `read from ${source}`).lastInsertRowid,
  );
  fs.mkdirSync(path.join(config.dataDir, "raw"), { recursive: true });
  fs.writeFileSync(path.join(config.dataDir, "raw", `${id}.eml`), buildRawEmail({ subject: name, text }));
  return id;
}

/**
 * Bring a school calendar in. Days off and first/last day go straight on the calendar;
 * other school events (meetings, webinars) go to Check, or are skipped, per setting.
 * Safe to run again: events are matched by their feed id, and moved if the school changes the date.
 */
export async function importIcs(text: string, source: string) {
  const name = "School calendar";
  const emailId = feedEmail(name, source);
  const today = DateTime.now().setZone(config.tz).toISODate()!;
  const horizon = DateTime.now().setZone(config.tz).plus({ days: 60 }).toISODate()!;
  const others = getSetting("school_feed_others");
  const result = { added: 0, moved: 0, toCheck: 0, skipped: 0, errors: [] as string[] };

  for (const e of parseIcs(text)) {
    if ((e.end_date ?? e.date) < today) continue;
    const kind = classify(e);
    if (kind === "other" && (others === "skip" || e.date > horizon)) continue;
    const title = tidyTitle(e.title);
    const existing = db.prepare("SELECT * FROM items WHERE ext_uid = ?").get(e.uid) as ItemRow | undefined;

    if (existing) {
      const changed = existing.date !== e.date || (existing.end_date ?? null) !== e.end_date || (existing.start_time ?? null) !== e.start_time;
      if (!changed) continue;
      db.prepare("UPDATE items SET title = ?, date = ?, end_date = ?, start_time = ?, end_time = ? WHERE id = ?").run(title, e.date, e.end_date, e.start_time, e.end_time, existing.id);
      if (existing.status === "added") {
        try {
          await putEvent(db.prepare("SELECT * FROM items WHERE id = ?").get(existing.id) as ItemRow, db.prepare("SELECT * FROM emails WHERE id = ?").get(emailId) as EmailRow);
        } catch (err) {
          result.errors.push(`${title}: ${errMsg(err)}`);
        }
      }
      result.moved++;
      continue;
    }

    // Already there from the built-in list or an email? Don't add it twice.
    if (kind === "day-off") {
      const covered = db.prepare("SELECT id FROM items WHERE no_school = 1 AND status = 'added' AND date = ?").get(e.date) as { id: number } | undefined;
      if (covered) {
        db.prepare("UPDATE items SET ext_uid = ? WHERE id = ? AND ext_uid IS NULL").run(e.uid, covered.id);
        result.skipped++;
        continue;
      }
    }

    const id = Number(
      db.prepare(
        `INSERT INTO items (email_id, kind, title, date, end_date, start_time, end_time, location, notes, no_school, confidence, status, review_reason, ext_uid)
         VALUES (?, 'event', ?, ?, ?, ?, ?, ?, ?, ?, 1, 'pending', ?, ?)`,
      ).run(
        emailId, title, e.date, e.end_date, e.start_time, e.end_time, e.location,
        e.url ? (e.url.startsWith("http") ? e.url : "https://" + e.url) : null,
        kind === "day-off" ? 1 : 0,
        kind === "other" ? "On the school calendar — add it if you're going" : null,
        e.uid,
      ).lastInsertRowid,
    );
    if (kind === "other") {
      result.toCheck++;
      continue;
    }
    try {
      await approve(id);
      result.added++;
    } catch (err) {
      result.errors.push(`${title}: ${errMsg(err)}`);
    }
  }
  setSetting("last_feed_sync", new Date().toISOString());
  return result;
}

/** Fetch the school's Subscribe link (webcal:// works) and import it. */
export async function syncSchoolFeed() {
  const url = getSetting("school_feed_url").trim();
  if (!url) return null;
  const res = await fetch(url.replace(/^webcal:\/\//i, "https://"), { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`school calendar said ${res.status}`);
  return importIcs(await res.text(), url);
}
