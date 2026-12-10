import express, { type Request, type Response, type NextFunction } from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DateTime } from "luxon";
import { config, has } from "./config.js";
import { db, allSettings, setSetting, DEFAULT_SETTINGS, type EmailRow, type ItemRow } from "./db.js";
import { parseRaw } from "./mail.js";
import { ingest, approve, reject, edit, reprocess } from "./pipeline.js";
import { ollamaUp } from "./extract.js";
import { listCalendars } from "./calendar.js";
import { queue, flush } from "./sms.js";
import { dailyDigest, weeklyDigest } from "./digest.js";
import { tick, status as schedStatus } from "./scheduler.js";
import { errMsg } from "./log.js";

const here = path.dirname(fileURLToPath(import.meta.url));

type Handler = (req: Request, res: Response) => unknown | Promise<unknown>;
const h = (fn: Handler) => async (req: Request, res: Response) => {
  try {
    const out = await fn(req, res);
    if (!res.headersSent) res.json(out ?? { ok: true });
  } catch (e) {
    res.status(400).json({ error: errMsg(e) });
  }
};
const id = (req: Request) => Number(req.params.id);

function withItems(emails: EmailRow[]) {
  if (!emails.length) return [];
  const items = db
    .prepare(`SELECT * FROM items WHERE email_id IN (${emails.map(() => "?").join(",")}) ORDER BY date, start_time`)
    .all(...emails.map((e) => e.id)) as ItemRow[];
  return emails.map((e) => ({
    ...e,
    kids: e.kids ? JSON.parse(e.kids) : [],
    attachments: e.attachments ? JSON.parse(e.attachments) : [],
    body_text: undefined,
    items: items.filter((i) => i.email_id === e.id),
  }));
}

export function createServer() {
  const app = express();

  if (config.uiPassword) {
    app.use((req: Request, res: Response, next: NextFunction) => {
      const [, b64] = (req.headers.authorization ?? "").split(" ");
      const [, pass] = Buffer.from(b64 ?? "", "base64").toString().split(":");
      if (pass === config.uiPassword) return next();
      res.set("WWW-Authenticate", 'Basic realm="Mailbox"').status(401).send("Password needed");
    });
  }

  app.use(express.json({ limit: "1mb" }));
  app.use(express.static(path.join(here, "..", "public")));

  app.get("/api/status", h(async () => {
    const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
    return {
      dryRun: config.dryRun,
      inbox: has.imap() ? config.imap.user : null,
      calendar: has.calendar() ? config.caldav.calendar : null,
      sms: has.sms(),
      claude: has.claude() ? config.anthropic.model : null,
      local: { model: config.ollama.model, url: config.ollama.url, up: await ollamaUp() },
      lastPoll: schedStatus.lastPoll,
      lastError: schedStatus.lastError,
      counts: {
        review: count("SELECT COUNT(*) n FROM items WHERE status = 'pending'"),
        waiting: count("SELECT COUNT(*) n FROM emails WHERE status = 'waiting'"),
        errors: count("SELECT COUNT(*) n FROM emails WHERE status = 'error'"),
        thisMonthClaude: count("SELECT COUNT(*) n FROM emails WHERE engine LIKE '%claude' AND created_at >= date('now','start of month')"),
        thisMonthLocal: count("SELECT COUNT(*) n FROM emails WHERE engine = 'local' AND created_at >= date('now','start of month')"),
      },
    };
  }));

  app.post("/api/check-now", h(async () => {
    await tick();
    return { ok: true };
  }));

  // ── Emails
  app.get("/api/emails", h((req) => {
    const show = String(req.query.show ?? "relevant");
    const where = show === "all" ? "1=1" : show === "ignored" ? "status = 'ignored'" : show === "problems" ? "status IN ('error','waiting')" : "status != 'ignored'";
    const rows = db.prepare(`SELECT * FROM emails WHERE ${where} ORDER BY received_at DESC LIMIT 150`).all() as EmailRow[];
    return withItems(rows);
  }));

  app.get("/api/emails/:id", h((req) => {
    const e = db.prepare("SELECT * FROM emails WHERE id = ?").get(id(req)) as EmailRow | undefined;
    if (!e) throw new Error("not found");
    return { ...withItems([e])[0], body_text: e.body_text };
  }));

  app.post("/api/emails/:id/reprocess", h(async (req) => {
    const engine = req.body?.engine === "claude" || req.body?.engine === "local" ? req.body.engine : undefined;
    await reprocess(id(req), engine);
  }));

  // Drop in a saved .eml to try things without forwarding real mail.
  app.post("/api/emails/upload", express.raw({ type: () => true, limit: "30mb" }), h(async (req) => {
    const mail = await parseRaw(req.body as Buffer);
    const dupe = db.prepare("SELECT id FROM emails WHERE message_id = ?").get(mail.messageId) as { id: number } | undefined;
    if (dupe) {
      await reprocess(dupe.id);
      return { id: dupe.id };
    }
    return { id: await ingest(mail) };
  }));

  // ── Items
  app.get("/api/items", h((req) => {
    const view = String(req.query.view ?? "upcoming");
    const today = DateTime.now().setZone(config.tz).toISODate();
    const sql =
      view === "review"
        ? "SELECT i.*, e.subject, e.from_name, e.from_addr FROM items i JOIN emails e ON e.id = i.email_id WHERE i.status = 'pending' ORDER BY i.date"
        : "SELECT i.*, e.subject, e.from_name, e.from_addr FROM items i JOIN emails e ON e.id = i.email_id WHERE i.status = 'added' AND COALESCE(i.end_date, i.date) >= ? ORDER BY i.date, COALESCE(i.start_time,'00:00') LIMIT 200";
    return view === "review" ? db.prepare(sql).all() : db.prepare(sql).all(today);
  }));
  app.post("/api/items/:id/approve", h((req) => approve(id(req))));
  app.post("/api/items/:id/reject", h((req) => reject(id(req))));
  app.patch("/api/items/:id", h((req) => edit(id(req), req.body ?? {})));

  // ── Kids
  app.get("/api/kids", h(() => db.prepare("SELECT * FROM kids ORDER BY id").all()));
  app.post("/api/kids", h((req) => {
    const { name, details } = req.body ?? {};
    if (!name) throw new Error("name needed");
    if (req.body.id) db.prepare("UPDATE kids SET name = ?, details = ? WHERE id = ?").run(name, details ?? null, req.body.id);
    else db.prepare("INSERT INTO kids (name, details) VALUES (?, ?)").run(name, details ?? null);
  }));
  app.delete("/api/kids/:id", h((req) => void db.prepare("DELETE FROM kids WHERE id = ?").run(id(req))));

  // ── People who get texts
  app.get("/api/recipients", h(() => db.prepare("SELECT * FROM recipients ORDER BY id").all()));
  app.post("/api/recipients", h((req) => {
    const { name, phone, alerts = true, digests = true } = req.body ?? {};
    const clean = String(phone ?? "").replace(/[^\d+]/g, "");
    const e164 = clean.startsWith("+") ? clean : clean.length === 10 ? "+1" + clean : clean.length === 11 && clean.startsWith("1") ? "+" + clean : "";
    if (!name || !e164) throw new Error("name and a phone number like 613-555-0123 needed");
    const args = [name, e164, alerts ? 1 : 0, digests ? 1 : 0];
    if (req.body.id) db.prepare("UPDATE recipients SET name = ?, phone = ?, alerts = ?, digests = ? WHERE id = ?").run(...args, req.body.id);
    else db.prepare("INSERT INTO recipients (name, phone, alerts, digests) VALUES (?, ?, ?, ?)").run(...args);
  }));
  app.delete("/api/recipients/:id", h((req) => void db.prepare("DELETE FROM recipients WHERE id = ?").run(id(req))));

  // ── Settings
  app.get("/api/settings", h(() => allSettings()));
  app.put("/api/settings", h((req) => {
    for (const [k, v] of Object.entries(req.body ?? {})) if (k in DEFAULT_SETTINGS) setSetting(k, String(v));
    return allSettings();
  }));

  // ── Texts
  app.get("/api/messages", h(() => db.prepare("SELECT * FROM messages ORDER BY id DESC LIMIT 100").all()));
  app.post("/api/messages/test", h(async () => {
    queue("test", "Mailbox is set up. You'll get texts like this when a school or team email needs something from you.");
    await flush();
  }));
  app.get("/api/digest-preview", h(() => ({ daily: dailyDigest(), weekly: weeklyDigest() })));

  app.get("/api/calendars", h(async () => {
    if (!has.calendar()) throw new Error("calendar login isn't set up (CALDAV_USER / CALDAV_PASSWORD)");
    return listCalendars();
  }));

  app.get(/^\/(?!api\/).*/, (_req, res) => res.sendFile(path.join(here, "..", "public", "index.html")));
  return app;
}
