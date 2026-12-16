import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";

fs.mkdirSync(config.dataDir, { recursive: true });
export const db = new Database(path.join(config.dataDir, "mailbox.db"));
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
CREATE TABLE IF NOT EXISTS emails (
  id INTEGER PRIMARY KEY,
  message_id TEXT UNIQUE,
  from_name TEXT,
  from_addr TEXT,
  subject TEXT,
  received_at TEXT,
  body_text TEXT,
  attachments TEXT,              -- JSON list of {filename, contentType, size, used}
  summary TEXT,
  kids TEXT,                     -- JSON list of kid names
  category TEXT,
  relevant INTEGER,
  urgency TEXT,
  status TEXT NOT NULL DEFAULT 'new',   -- new | waiting | processed | error | ignored
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  engine TEXT,                   -- which AI read it: local | claude | local→claude
  engine_note TEXT,              -- why it went where it went
  tokens_in INTEGER, tokens_out INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY,
  email_id INTEGER NOT NULL REFERENCES emails(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,            -- event | deadline | payment | form | bring | info
  title TEXT NOT NULL,
  kid TEXT,
  date TEXT,                     -- YYYY-MM-DD (local)
  start_time TEXT,               -- HH:MM (local) or null for all day
  end_date TEXT,
  end_time TEXT,
  location TEXT,
  notes TEXT,
  amount TEXT,
  confidence REAL,
  replaces_item_id INTEGER,      -- set when this looks like a change to an earlier item
  status TEXT NOT NULL DEFAULT 'pending', -- pending | added | rejected | duplicate | info
  review_reason TEXT,
  cal_uid TEXT,
  cal_url TEXT,
  cal_etag TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS items_date ON items(date);

CREATE TABLE IF NOT EXISTS kids (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  details TEXT                   -- school, grade, teacher, teams, programs… anything that helps match emails
);

CREATE TABLE IF NOT EXISTS recipients (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT NOT NULL,           -- E.164, e.g. +16135550123
  alerts INTEGER NOT NULL DEFAULT 1,
  digests INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,            -- alert | daily | weekly | test
  body TEXT NOT NULL,
  email_id INTEGER,
  status TEXT NOT NULL DEFAULT 'queued', -- queued | sent | failed | dry-run
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  sent_at TEXT
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- "Always ignore this sender" / "this sender is always about Alex". sender is an address or @domain.
CREATE TABLE IF NOT EXISTS sender_rules (
  id INTEGER PRIMARY KEY,
  sender TEXT NOT NULL UNIQUE,
  kid TEXT,
  ignore INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Texts you send back to the Mailbox number.
CREATE TABLE IF NOT EXISTS inbound (
  id INTEGER PRIMARY KEY,
  sid TEXT UNIQUE,
  from_phone TEXT,
  body TEXT,
  reply TEXT,
  received_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

/** Add a column to an existing table if an older database doesn't have it yet. */
function addColumn(table: string, column: string, type: string) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}
addColumn("emails", "source", "TEXT NOT NULL DEFAULT 'email'"); // email | upload | school-year
addColumn("items", "done_at", "TEXT");
addColumn("items", "done_by", "TEXT");
addColumn("items", "no_school", "INTEGER NOT NULL DEFAULT 0");
addColumn("items", "repeat_until", "TEXT");   // weekly until this date
addColumn("items", "driver_id", "INTEGER");   // recipients.id of who's taking them
addColumn("items", "conflict", "TEXT");       // double-booking note
addColumn("items", "reg_alerted_at", "TEXT"); // registration-opens text sent
addColumn("recipients", "caldav_user", "TEXT");     // their own Apple ID, for double-booking checks
addColumn("recipients", "caldav_password", "TEXT"); // app-specific password
addColumn("recipients", "calendars", "TEXT");       // comma list of their calendars to check; blank = all
addColumn("items", "ext_uid", "TEXT");      // id from an imported calendar feed, so re-syncs update instead of duplicating
addColumn("messages", "urgent", "INTEGER NOT NULL DEFAULT 0");
addColumn("messages", "to_phone", "TEXT");
addColumn("sender_rules", "trusted", "INTEGER NOT NULL DEFAULT 0"); // you've approved mail from this sender
addColumn("messages", "retries", "INTEGER NOT NULL DEFAULT 0"); // failed sends are retried with a growing wait
addColumn("messages", "next_try_at", "TEXT");                    // ISO time; null = send now          // set for a reply to one person; null = everyone

/** Kinds that are things to do (get a checkbox, nudges, DONE by text). */
export const TODO_KINDS = ["deadline", "form", "payment", "bring", "registration"];

export const DEFAULT_SETTINGS: Record<string, string> = {
  ai_mode: "local",
  local_wait_minutes: "15", // legacy setting; no cloud fallback
  auto_add_confidence: "0.8",   // items at or above this go straight to the calendar
  alerts_on: "1",
  quiet_start: "21:00",          // alerts that arrive in quiet hours wait until quiet_end
  quiet_end: "07:00",
  daily_digest_on: "1",
  daily_digest_time: "19:00",    // "Tomorrow:" text, only sent if tomorrow has something
  weekly_digest_on: "1",
  weekly_digest_day: "7",        // 1 = Monday … 7 = Sunday
  weekly_digest_time: "18:00",
  urgent_from: "05:30",          // urgent alerts (bus cancellations, closures) may go out from here, even in quiet hours
  morning_text_on: "1",          // school-day morning text: what to bring, what's due, no-school days
  morning_text_time: "07:00",
  registration_lead_minutes: "10", // text this long before registration opens
  replies_on: "1",               // read texts sent back to the Mailbox number
  news_url: "", // public school news archive
  school_feed_url: "", // school calendar, re-checked nightly
  school_feed_others: "check",   // other school events (meetings, webinars): check = ask in Check · skip = ignore
  trust_new_senders: "check",    // mail from a sender you haven't approved before: check = Check only, no texts · trust = treat like any other
  pool_on: "1",                  // keep the drop-in swim schedule on its own calendar
  pool_page_url: "",
  pool_calendar: "Pool",         // iCloud calendar for swims (make it and share it, like Kids)
  pool_types: "public,parent,tot,leisure,toonie", // which sessions count as family swims
};

export function getSetting(key: string): string {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value ?? DEFAULT_SETTINGS[key] ?? "";
}
export function allSettings(): Record<string, string> {
  const out = { ...DEFAULT_SETTINGS };
  for (const r of db.prepare("SELECT key, value FROM settings").all() as { key: string; value: string }[]) out[r.key] = r.value;
  return out;
}
export function setSetting(key: string, value: string) {
  db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

export type EmailRow = {
  id: number; message_id: string; from_name: string | null; from_addr: string | null; subject: string | null;
  received_at: string | null; body_text: string | null; attachments: string | null; summary: string | null;
  kids: string | null; category: string | null; relevant: number | null; urgency: string | null;
  status: string; error: string | null; attempts: number; source: string; engine: string | null; engine_note: string | null; created_at: string;
};

export type ItemRow = {
  id: number; email_id: number; kind: string; title: string; kid: string | null; date: string | null;
  start_time: string | null; end_date: string | null; end_time: string | null; location: string | null;
  notes: string | null; amount: string | null; confidence: number | null; replaces_item_id: number | null;
  status: string; review_reason: string | null; cal_uid: string | null; cal_url: string | null; cal_etag: string | null;
  created_at: string; done_at: string | null; done_by: string | null; no_school: number; repeat_until: string | null;
  driver_id: number | null; conflict: string | null; reg_alerted_at: string | null; ext_uid: string | null;
};

export type Kid = { id: number; name: string; details: string | null };
export type Recipient = {
  id: number; name: string; phone: string; alerts: number; digests: number;
  caldav_user: string | null; caldav_password: string | null; calendars: string | null;
};
export type SenderRule = { id: number; sender: string; kid: string | null; ignore: number; trusted: number };

/** Which rule applies to an address: exact address beats @domain. */
export function ruleFor(addr: string | null): SenderRule | undefined {
  if (!addr) return undefined;
  const a = addr.toLowerCase();
  const domain = "@" + a.split("@")[1];
  return (db.prepare("SELECT * FROM sender_rules WHERE sender = ?").get(a) ??
    db.prepare("SELECT * FROM sender_rules WHERE sender = ?").get(domain)) as SenderRule | undefined;
}

// One-time, for databases from before sender trust existed: anyone whose mail already made it onto
// the calendar is trusted, so turning this on doesn't send all of your usual mail to Check.
if (!db.prepare("SELECT 1 FROM settings WHERE key = 'senders_backfilled'").get()) {
  db.exec(`
    INSERT INTO sender_rules (sender, trusted)
      SELECT DISTINCT lower(e.from_addr), 1 FROM emails e JOIN items i ON i.email_id = e.id
      WHERE e.source = 'email' AND e.from_addr IS NOT NULL AND i.status = 'added'
    ON CONFLICT(sender) DO UPDATE SET trusted = 1;
    INSERT INTO settings (key, value) VALUES ('senders_backfilled', '1');
  `);
}

/** Has this sender been approved (or given a rule) before? */
export function senderKnown(addr: string | null): boolean {
  const r = ruleFor(addr);
  return !!r && !r.ignore;
}

/** Mark a sender's address as trusted (after you approve something from them). */
export function trustSender(addr: string | null) {
  if (!addr) return;
  db.prepare("INSERT INTO sender_rules (sender, trusted) VALUES (?, 1) ON CONFLICT(sender) DO UPDATE SET trusted = 1 WHERE ignore = 0").run(addr.toLowerCase());
}
