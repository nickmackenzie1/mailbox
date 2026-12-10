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
`);

export const DEFAULT_SETTINGS: Record<string, string> = {
  ai_mode: "hybrid",            // hybrid = local first, Claude for images/unsure/box down · local · claude
  local_wait_minutes: "15",     // in hybrid, how long an email waits for the box before Claude takes it
  auto_add_confidence: "0.8",   // items at or above this go straight to the calendar
  alerts_on: "1",
  quiet_start: "21:00",          // alerts that arrive in quiet hours wait until quiet_end
  quiet_end: "07:00",
  daily_digest_on: "1",
  daily_digest_time: "19:00",    // "Tomorrow:" text, only sent if tomorrow has something
  weekly_digest_on: "1",
  weekly_digest_day: "7",        // 1 = Monday … 7 = Sunday
  weekly_digest_time: "18:00",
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
  status: string; error: string | null; attempts: number; engine: string | null; engine_note: string | null; created_at: string;
};

export type ItemRow = {
  id: number; email_id: number; kind: string; title: string; kid: string | null; date: string | null;
  start_time: string | null; end_date: string | null; end_time: string | null; location: string | null;
  notes: string | null; amount: string | null; confidence: number | null; replaces_item_id: number | null;
  status: string; review_reason: string | null; cal_uid: string | null; cal_url: string | null; cal_etag: string | null;
  created_at: string;
};

export type Kid = { id: number; name: string; details: string | null };
export type Recipient = { id: number; name: string; phone: string; alerts: number; digests: number };
