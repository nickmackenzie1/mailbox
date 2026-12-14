import fs from "node:fs";
import path from "node:path";
import { DateTime } from "luxon";
import { config, has } from "./config.js";
import { db, getSetting, ruleFor, TODO_KINDS, type EmailRow, type ItemRow, type Kid } from "./db.js";
import { parseRaw, type IncomingEmail } from "./mail.js";
import { prepare, withClaude, withLocal, ollamaUp, type Extraction, type KnownItem } from "./extract.js";
import { putEvent, deleteEvent, eventTitle } from "./calendar.js";
import { checkConflict } from "./conflicts.js";
import { queue } from "./sms.js";
import { log, errMsg } from "./log.js";

const rawDir = path.join(config.dataDir, "raw");
fs.mkdirSync(rawDir, { recursive: true });
const rawPath = (id: number) => path.join(rawDir, `${id}.eml`);

const MAX_ATTEMPTS = 4;

/** A new email arrived: keep a copy, then read it. */
export async function ingest(mail: IncomingEmail, source: "email" | "upload" | "school-year" | "website" = "email"): Promise<number> {
  const info = db
    .prepare("INSERT INTO emails (message_id, from_name, from_addr, subject, received_at, body_text, source) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(mail.messageId, mail.fromName, mail.fromAddr?.toLowerCase() ?? null, mail.subject, mail.receivedAt, mail.text.slice(0, 200_000), source);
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

  const rule = email.source === "email" ? ruleFor(email.from_addr) : undefined;
  if (rule?.ignore) {
    db.prepare("UPDATE emails SET status = 'ignored', relevant = 0, engine = 'rule', engine_note = ?, error = NULL WHERE id = ?").run(`you said to always ignore ${rule.sender}`, id);
    return;
  }
  const hints = { senderKid: rule?.kid ?? null, schoolYear: email.source === "school-year" };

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
      out = await withClaude(mail, prep, kids, known, hints);
      engine = prefix + "claude";
      note = why;
    };

    if (mode === "claude") {
      await claude(force ? "you asked for Claude" : "Claude-only mode");
    } else if (mode === "hybrid" && hints.schoolYear && has.claude()) {
      await claude("school-year calendars are big tables");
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
          out = await withLocal(mail, prep, kids, known, hints);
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
    let reviewIn = 0, reviewOut = 0;
    // Review readable mail locally before committing any calendar changes.
    if (engine === "local" && !hints.schoolYear) {
      try {
        const review = await withLocal(mail, prep, kids, known, { ...hints, review: result });
        reviewIn = review.tokensIn; reviewOut = review.tokensOut;
        const key = (i: Extraction["items"][number]) => [i.kind, i.title.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ""), i.date, i.kid?.toLowerCase()].join("|");
        const seen = new Set(result.items.map(key));
        let recovered = 0;
        for (const item of review.result.items) {
          const k = key(item);
          if (seen.has(k)) continue;
          seen.add(k);
          // Recovered dated items must be reviewed by a parent, not auto-added.
          result.items.push({ ...item, confidence: 0, same_as: null, notes: ["Recovered by second AI pass; verify against original email.", item.notes].filter(Boolean).join(" ") });
          recovered++;
        }
        if (recovered) { result.relevant = true; result.summary += " Additional details recovered by verification; check the extracted items."; }
        note += `; verification complete (${recovered} additional)`;
      } catch {
        note += "; verification unavailable";
      }
    }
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
      tokensIn + reviewIn,
      tokensOut + reviewOut,
      id,
    );
    log("pipeline", `#${id} read by ${engine}: ${result.summary}`);
    if (result.relevant) await act(id, result, hints.senderKid, email.source === "website");
  } catch (e) {
    db.prepare("UPDATE emails SET status = 'error', error = ? WHERE id = ?").run(errMsg(e), id);
    log("pipeline", `#${id} failed:`, errMsg(e));
  }
}

function sameWhen(a: { date: string | null; start_time: string | null }, b: { date: string | null; start_time: string | null }) {
  return a.date === b.date && (a.start_time ?? "") === (b.start_time ?? "");
}

async function act(emailId: number, r: Extraction, senderKid: string | null = null, reviewOnly = false) {
  const insert = db.prepare(
    `INSERT INTO items (email_id, kind, title, kid, date, start_time, end_date, end_time, location, notes, amount, confidence, replaces_item_id, status, review_reason, no_school, repeat_until)
     VALUES (@email_id, @kind, @title, @kid, @date, @start_time, @end_date, @end_time, @location, @notes, @amount, @confidence, @replaces_item_id, @status, @review_reason, @no_school, @repeat_until)`,
  );
  const created: number[] = [];

  for (const i of r.items) {
    const kid = i.kid ?? senderKid;
    const suggested = i.same_as ? (db.prepare("SELECT * FROM items WHERE id = ? AND status IN ('added','pending')").get(i.same_as) as ItemRow | undefined) : undefined;
    const exact = i.date ? (db.prepare("SELECT * FROM items WHERE date = ? AND kind = ? AND lower(trim(title)) = lower(trim(?)) AND coalesce(kid, '') = coalesce(?, '') AND status IN ('added','pending') ORDER BY status = 'added' DESC, id LIMIT 1").get(i.date, i.kind, i.title, kid) as ItemRow | undefined) : undefined;
    const old = exact ?? (suggested && suggested.kind === i.kind && (suggested.kid ?? null) === kid ? suggested : undefined);
    let status = "pending";
    let reason: string | null = null;
    let replaces: number | null = null;

    if (i.date && (i.repeat_weekly_until ?? i.end_date ?? i.date) < DateTime.now().setZone(config.tz).toISODate()! && i.kind !== "info") {
      status = "duplicate";
      reason = "Historical item — no calendar action";
    } else if (!i.date && i.kind !== "info") {
      reason = "Missing date — check the original email";
    } else if (i.kind === "info") {
      status = "info";
    } else if (old && sameWhen(old, i) && (!i.end_time || old.end_time === i.end_time) && (!i.end_date || old.end_date === i.end_date) && (!i.location || old.location === i.location)) {
      status = "duplicate";
      reason = `Same as #${old.id} (${old.title})`;
    } else if (old) {
      replaces = old.id;
      reason = `Looks like a change to #${old.id} "${old.title}" (was ${old.date}${old.start_time ? " " + old.start_time : ""})`;
      // Changes to an existing appointment require review; never silently overwrite complementary details.
      status = "pending";
    } else if (i.confidence >= threshold()) {
      status = "add";
    } else {
      reason = `Not sure (${Math.round(i.confidence * 100)}%) — check the date, time or kid`;
    }

    if (reviewOnly && (status === "add" || status === "update")) { status = "pending"; reason = "Website announcement — confirm before adding"; }
    const row = {
      email_id: emailId, kind: i.kind, title: i.title, kid: i.kid ?? senderKid, date: i.date, start_time: i.start_time,
      end_date: i.end_date, end_time: i.end_time, location: i.location, notes: i.notes, amount: i.amount,
      confidence: i.confidence, replaces_item_id: replaces,
      status: status === "add" || status === "update" ? "pending" : status, review_reason: reason,
      no_school: i.no_school ? 1 : 0, repeat_until: i.repeat_weekly_until,
    };
    const itemId = Number(insert.run(row).lastInsertRowid);
    created.push(itemId);

    if (status === "add" || status === "update") {
      try {
        await approve(itemId);
      } catch (e) {
        db.prepare("UPDATE items SET review_reason = ? WHERE id = ?").run(`Couldn't add to calendar: ${errMsg(e)}`, itemId);
      }
    }
  }

  // Double-booking check for timed events that made it onto the calendar.
  for (const itemId of created) {
    const it = getItem(itemId)!;
    if (it.status === "added" && it.start_time && it.kind === "event") await checkConflict(it).catch(() => null);
  }

  if (!reviewOnly && r.urgency !== "none" && r.alert_text && getSetting("alerts_on") === "1") {
    const items = created.map((x) => getItem(x)!).filter(Boolean);
    queue("alert", r.alert_text + replyHints(items), emailId, { urgent: r.urgency === "urgent" });
  }
}

/** The "Reply DONE 12" lines added under an alert, so you can act on it from the text. */
function replyHints(items: ItemRow[]): string {
  if (getSetting("replies_on") !== "1") return "";
  const lines: string[] = [];
  const todos = items.filter((i) => TODO_KINDS.includes(i.kind) && i.kind !== "registration" && ["added", "pending"].includes(i.status) && i.date);
  if (todos.length === 1) lines.push(`Reply DONE ${todos[0].id} when it's done.`);
  else if (todos.length > 1) lines.push("Reply " + todos.map((t) => `DONE ${t.id} (${t.title.toLowerCase().slice(0, 24)})`).join(" · "));
  for (const p of items.filter((i) => i.status === "pending" && i.date)) {
    lines.push(`Not sure: ${eventTitle(p)} ${DateTime.fromISO(p.date!).toFormat("ccc LLL d")}? ADD ${p.id} or SKIP ${p.id}`);
  }
  for (const c of items.filter((i) => i.conflict)) lines.push(`Heads up: ${c.conflict}.`);
  return lines.length ? "\n" + lines.join("\n") : "";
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

const EDITABLE = ["title", "kid", "date", "start_time", "end_date", "end_time", "location", "notes", "kind", "repeat_until"] as const;

export async function edit(itemId: number, changes: Partial<Record<(typeof EDITABLE)[number], string | null>>) {
  const item = getItem(itemId);
  if (!item) throw new Error("no such item");
  // Learn from it: if you change which kid this is, that sender is probably always about that kid.
  if ("kid" in changes && changes.kid && changes.kid !== item.kid) {
    const email = getEmail(item.email_id);
    if (email.source === "email" && email.from_addr) {
      db.prepare(
        "INSERT INTO sender_rules (sender, kid) VALUES (?, ?) ON CONFLICT(sender) DO UPDATE SET kid = excluded.kid WHERE ignore = 0",
      ).run(email.from_addr.toLowerCase(), changes.kid);
    }
  }
  for (const k of EDITABLE) {
    if (k in changes) {
      const v = changes[k];
      db.prepare(`UPDATE items SET ${k} = ? WHERE id = ?`).run(v === "" ? null : v, itemId);
    }
  }
  if ("no_school" in changes) db.prepare("UPDATE items SET no_school = ? WHERE id = ?").run((changes as { no_school?: unknown }).no_school ? 1 : 0, itemId);
  const updated = getItem(itemId)!;
  if (updated.status === "added") {
    const where = await putEvent(updated, getEmail(updated.email_id));
    db.prepare("UPDATE items SET cal_etag = ? WHERE id = ?").run(where.etag, itemId);
    if (updated.start_time && updated.kind === "event") await checkConflict(updated).catch(() => null);
  }
}

export function setDone(itemId: number, done: boolean, by: string | null = null) {
  if (!getItem(itemId)) throw new Error(`there's no #${itemId}`);
  db.prepare("UPDATE items SET done_at = ?, done_by = ? WHERE id = ?").run(done ? new Date().toISOString() : null, done ? by : null, itemId);
}

/** Who's taking them. Returns a double-booking note if their own calendar says they're busy. */
export async function setDriver(itemId: number, recipientId: number | null): Promise<string | null> {
  const item = getItem(itemId);
  if (!item) throw new Error(`there's no #${itemId}`);
  if (recipientId && !db.prepare("SELECT 1 FROM recipients WHERE id = ?").get(recipientId)) throw new Error("no such person");
  db.prepare("UPDATE items SET driver_id = ? WHERE id = ?").run(recipientId, itemId);
  const updated = getItem(itemId)!;
  if (updated.status === "added") {
    await putEvent(updated, getEmail(updated.email_id)).catch(() => {}); // the event notes say who's taking them
  }
  return updated.start_time ? checkConflict(updated).catch(() => null) : null;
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
