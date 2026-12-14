import { createHash } from "node:crypto";
import { db, getSetting, setSetting } from "./db.js";
import { ingest } from "./pipeline.js";
import { parseRaw } from "./mail.js";
import { publicHtml, newsLinks, article } from "./web-news.js";

let busy = false;
export async function syncNews() {
  const configured = getSetting("news_url");
  if (!configured || busy) return;
  const last = Date.parse(getSetting("news_last_check"));
  if (Date.now() - last < 2 * 3600_000) return;
  busy = true;
  try {
    const base = new URL(configured);
    const links = newsLinks(await publicHtml(base), base);
    if (!links.length) throw new Error("No recognizable news links");
    for (const url of links.slice(0, 2)) {
      const a = article(await publicHtml(url));
      const date = a.date ? new Date(a.date.replace(/\\s+\\+0000 UTC$/, "Z").replace(" ", "T")) : new Date(NaN);
      if (!Number.isFinite(date.getTime()) || Date.now() - date.getTime() > 14 * 86400_000) continue;
      const id = createHash("sha256").update(url.href + a.hash).digest("hex") + "@website.invalid";
      if (db.prepare("SELECT 1 FROM emails WHERE message_id = ?").get("<" + id + ">")) continue;
      const body = "Original article: " + url.href + "\n\n" + a.text + "\n\nImage references (not analyzed): " + a.images.length;
      const raw = ["From: School News <news@website.invalid>", "Message-ID: <" + id + ">", "Date: " + date.toUTCString(), "Subject: =?UTF-8?B?" + Buffer.from(a.title).toString("base64") + "?=", "MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: base64", "", Buffer.from(body).toString("base64")].join("\r\n");
      await ingest(await parseRaw(raw), "website");
    }
    setSetting("news_last_check", new Date().toISOString());
    setSetting("news_error", "");
  } catch (e) {
    setSetting("news_error", String(e));
    setSetting("news_last_check", new Date(Date.now() - 90 * 60_000).toISOString());
  } finally { busy = false; }
}
