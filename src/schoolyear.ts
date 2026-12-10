import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { config } from "./config.js";
import { db } from "./db.js";
import { approve } from "./pipeline.js";
import { errMsg } from "./log.js";

/** A minimal RFC822 message, so uploads go through the same path (and can be re-read) like any email. */
export function buildRawEmail(opts: { subject: string; text: string; attachment?: { filename: string; contentType: string; data: Buffer } }): Buffer {
  const boundary = "mb-" + crypto.randomBytes(8).toString("hex");
  const head = [
    "From: Mailbox <mailbox@mackenzie.house>",
    `Subject: ${opts.subject}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@mailbox.mackenzie.house>`,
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
