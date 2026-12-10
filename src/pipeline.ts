import fs from "node:fs";
import path from "node:path";
import { DateTime } from "luxon";
import { config, has } from "./config.js";
import { db, getSetting, type EmailRow, type ItemRow, type Kid } from "./db.js";
import { parseRaw, type IncomingEmail } from "./mail.js";
import { prepare, withClaude, withLocal, ollamaUp, type Extraction, type KnownItem } from "./extract.js";
import { putEvent, deleteEvent } from "./calendar.js";
import { queue } from "./sms.js";
import { log, errMsg } from "./log.js";

const rawDir = path.join(config.dataDir, "raw");
fs.mkdirSync(rawDir, { recursive: true });
const rawPath = (id: number) => path.join(rawDir, `${id}.eml`);

const MAX_ATTEMPTS = 4;

/** A new email arrived: keep a copy, then read it. */
export async function ingest(mail: IncomingEmail): Promise<number> {
  const info = db
    .prepare("INSERT INTO emails (message_id, from_name, from_addr, subject, received_at, body_text) VALUES (?, ?, ?, ?, ?, ?)")
    .run(mail.messageId, mail.fromName, mail.fromAddr, mail.subject, mail.receivedAt, mail.text.slice(0, 200_000));
  const id = Number(info.lastInsertRowid);
  fs.writeFileSync(rawPath(id), mail.raw);
  log("pipeline", `#${id} "${mail.subject}" from ${mail.fromAddr}`);
  await processEmail(id);
  return id;
}

type Engine = "local" | "claude";

function knownItems(): KnownItem[] {
  const since = DateTime.now().setZone(config.tz).minus({ days: 1 }).toISODate();
  return db
    .prepare(
      `SELECT id, title, kid, date, start_time, location FROM items
       WHERE status IN ('added','pending') AND date >= ? ORDER BY date LIMIT 120`,
    )
    .all(since) as KnownItem[];
}

const threshold = () => Number(getSetting("auto_add_confidence")) || 0.8;

/** Decide who reads it, read it, then act on what came back. `force` skips the routing. */
export async function processEmail(id: number, force?: Engine): Promise<void> {
  const email = db.prepare("SELECT * FROM emails WHERE id = ?").get(id) as EmailRow | undefined;
  if (!email) throw new Error(`no email #${id}`);
  db.prepare("UPDATE emails SET attempts = attempts + 1 WHERE id = ?").run(id);

  try {
    const mail = await parseRaw(fs.readFileSync(rawPath(id)));
    const prep = await prepare(mail);
    db.prepare("UPDATE emails SET attachments = ? WHERE id = ?").run(JSON.stringify(prep.used), id);
    const kids = db.prepare("SELECT * FROM kids ORDER BY id").all() as Kid[];
    const known = knownItems();

    const mode = force ?? getSetting("ai_mode");
    let engine = "";
    let note = "";
    let out: Awaited<ReturnType<typeof withClaude>> | null = null;

    const claude = async (why: string, prefix = "") => {
      if (!has.claude()) throw new Error(`needs Claude (${why}) but no ANTHROPIC_API_KEY is set`);
      out = await withClaude(mail, prep, kids, known);
      engine = prefix + "claude";
      note = why;
    };

    if (mode === "claude") {
      await claude(force ? "you asked for Claude" : "Claude-only mode");
    } else if (mode === "local" || (mode === "hybrid" && !(prep.needsVision && has.claude()))) {
      const up = await ollamaUp();
      if (!up) {
        const waited = DateTime.now().diff(DateTime.fromSQL(email.created_at, { zone: "utc" }), "minutes").minutes;
        const limit = Number(getSetting("local_wait_minutes")) || 15;
        if (mode === "hybrid" && has.claude() && waited >= limit) {
          await claude(`the box was unreachable for ${Math.round(waited)} min`);
        } else {
          db.prepare("UPDATE emails SET status = 'waiting', error = NULL, engine_note = ? WHERE id = ?").run("waiting for the box to come back", id);
          log("pipeline", `#${id} waiting for the box`);
          return;
        }
      } else {
        try {
          out = await withLocal(mail, prep, kids, known);
          engine = "local";
          note = prep.needsVision ? "has images/scans, but local-only mode" : "read on the box";
        } catch (e) {
          if (mode !== "hybrid" || !has.claude()) throw e;
          await claude(`local model failed: ${errMsg(e)}`, "local→");
        }
        if (mode === "hybrid" && engine === "local" && has.claude()) {
          const r = (out as unknown as { result: Extraction }).result;
          const unsure = r.items.filter((i) => i.date && i.confidence < threshold());
          if (unsure.length) await claude(`local model unsure about ${unsure.length} item(s)`, "local→");
        }
      }
    } else {
      await claude("image or scanned attachment");
    }

    const { result, tokensIn, tokensOut } = out!;
    db.prepare(
      `UPDATE emails SET summary = ?, kids = ?, category = ?, relevant = ?, urgency = ?, status = ?, error = NULL,
        engine = ?, engine_note = ?, tokens_in = ?, tokens_out = ? WHERE id = ?`,
    ).run(
      result.summary,
      JSON.stringify(result.kids),
      result.category,
      result.relevant ? 1 : 0,
      result.urgency,
      result.relevant ? "processed" : "ignored",
      engine,
      note,
      tokensIn,
      tokensOut,
      id,
    );
    log("pipeline", `#${id} read by ${engine}: ${result.summary}`);
    if (result.relevant) await act(id, result);
  } catch (e) {
    db.prepare("UPDATE emails SET status = 'error', error = ? WHERE id = ?").run(errMsg(e), id);
    log("pipeline", `#${id} failed:`, errMsg(e));
  }
}

function sameWhen(a: { date: string | null; start_time: string | null }, b: { date: string | null; start_time: string | null }) {
  return a.date === b.date && (a.start_time ?? "") === (b.start_time ?? "");
}

async function act(emailId: number, r: Extraction) {
  const insert = db.prepare(
    `INSERT INTO items (email_id, kind, title, kid, date, start_time, end_date, end_time, location, notes, amount, confidence, replaces_item_id, status, review_reason)
     VALUES (@email_id, @kind, @title, @kid, @date, @start_time, @end_date, @end_time, @location, @notes, @amount, @confidence, @replaces_item_id, @status, @review_reason)`,
  );

  for (const i of r.items) {
    const old = i.same_as ? (db.prepare("SELECT * FROM items WHERE id = ?").get(i.same_as) as ItemRow | undefined) : undefined;
    let status = "pending";
    let reason: string | null = null;
    let replaces: number | null = null;

    if (!i.date || i.kind === "info") {
      status = "info";
    } else if (old && sameWhen(old, i)) {
      status = "duplicate";
      reason = `Same as #${old.id} (${old.title})`;
    } else if (old) {
      replaces = old.id;
      reason = `Looks like a change to #${old.id} "${old.title}" (was ${old.date}${old.start_time ? " " + old.start_time : ""})`;
      status = i.confidence >= threshold() && old.status === "added" ? "update" : "pending";
    } else if (i.confidence >= threshold()) {
      status = "add";
    } else {
      reason = `Not sure (${Math.round(i.confidence * 100)}%) — check the date, time or kid`;
    }

    const row = {
      email_id: emailId, kind: i.kind, title: i.title, kid: i.kid, date: i.date, start_time: i.start_time,
      end_date: i.end_date, end_time: i.end_time, location: i.location, notes: i.notes, amount: i.amount,
      confidence: i.confidence, replaces_item_id: replaces,
      status: status === "add" || status === "update" ? "pending" : status, review_reason: reason,
    };
    const itemId = Number(insert.run(row).lastInsertRowid);

    if (status === "add" || status === "update") {
      try {
        await approve(itemId);
      } catch (e) {
        db.prepare("UPDATE items SET review_reason = ? WHERE id = ?").run(`Couldn't add to calendar: ${errMsg(e)}`, itemId);
      }
    }
  }

  if (r.urgency !== "none" && r.alert_text && getSetting("alerts_on") === "1") {
    queue("alert", r.alert_text, emailId);
  }
}

// ─── Actions from the web UI (also used by auto-add) ───────────────────────────

const getItem = (id: number) => db.prepare("SELECT * FROM items WHERE id = ?").get(id) as ItemRow | undefined;
const getEmail = (id: number) => db.prepare("SELECT * FROM emails WHERE id = ?").get(id) as EmailRow;

/** Put an item on the calendar. If it replaces an earlier one, the earlier event is moved instead of duplicated. */
export async function approve(itemId: number) {
  const item = getItem(itemId);
  if (!item) throw new Error("no such item");
  if (!item.date) throw new Error("needs a date first");
  const email = getEmail(item.email_id);
  const old = item.replaces_item_id ? getItem(item.replaces_item_id) : undefined;

  if (old && old.status === "added" && old.cal_url) {
    const where = await putEvent({ ...item, cal_uid: old.cal_uid, cal_url: old.cal_url, cal_etag: old.cal_etag }, email);
    db.prepare("UPDATE items SET status = 'added', review_reason = ?, cal_uid = ?, cal_url = ?, cal_etag = ? WHERE id = ?").run(
      `Moved #${old.id} on the calendar`, where.uid, where.url, where.etag, item.id,
    );
    db.prepare("UPDATE items SET status = 'duplicate', review_reason = ?, cal_url = NULL WHERE id = ?").run(`Replaced by #${item.id}`, old.id);
  } else {
    const where = await putEvent(item, email);
    db.prepare("UPDATE items SET status = 'added', cal_uid = ?, cal_url = ?, cal_etag = ? WHERE id = ?").run(where.uid, where.url, where.etag, item.id);
  }
}

export async function reject(itemId: number) {
  const item = getItem(itemId);
  if (!item) throw new Error("no such item");
  if (item.status === "added") await deleteEvent(item);
  db.prepare("UPDATE items SET status = 'rejected', cal_url = NULL WHERE id = ?").run(itemId);
}

const EDITABLE = ["title", "kid", "date", "start_time", "end_date", "end_time", "location", "notes", "kind"] as const;

export async function edit(itemId: number, changes: Partial<Record<(typeof EDITABLE)[number], string | null>>) {
  const item = getItem(itemId);
  if (!item) throw new Error("no such item");
  for (const k of EDITABLE) {
    if (k in changes) {
      const v = changes[k];
      db.prepare(`UPDATE items SET ${k} = ? WHERE id = ?`).run(v === "" ? null : v, itemId);
    }
  }
  const updated = getItem(itemId)!;
  if (updated.status === "added") {
    const where = await putEvent(updated, getEmail(updated.email_id));
    db.prepare("UPDATE items SET cal_etag = ? WHERE id = ?").run(where.etag, itemId);
  }
}

/** Read an email again from scratch (optionally with a specific engine). Its calendar events are taken down first. */
export async function reprocess(emailId: number, engine?: Engine) {
  const items = db.prepare("SELECT * FROM items WHERE email_id = ?").all(emailId) as ItemRow[];
  for (const it of items) if (it.status === "added") await deleteEvent(it).catch(() => {});
  db.prepare("DELETE FROM items WHERE email_id = ?").run(emailId);
  db.prepare("UPDATE emails SET attempts = 0 WHERE id = ?").run(emailId);
  await processEmail(emailId, engine);
}

/** Emails waiting for the box, or that failed for a temporary reason, get another go. */
export async function retryWaiting() {
  const rows = db
    .prepare("SELECT id FROM emails WHERE status = 'waiting' OR (status = 'error' AND attempts < ?) ORDER BY id")
    .all(MAX_ATTEMPTS) as { id: number }[];
  for (const r of rows) await processEmail(r.id);
}
