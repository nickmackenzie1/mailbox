import { ImapFlow } from "imapflow";
import { simpleParser, type ParsedMail } from "mailparser";
import { config, has } from "./config.js";
import { db } from "./db.js";
import { log, errMsg } from "./log.js";

export type Attachment = { filename: string; contentType: string; content: Buffer };

export type IncomingEmail = {
  messageId: string;
  fromName: string | null;
  fromAddr: string | null;
  subject: string;
  receivedAt: string;
  text: string;
  attachments: Attachment[];
  raw: Buffer;
};

/** Turn a raw RFC822 message into the shape the pipeline uses. */
export async function parseRaw(raw: Buffer | string): Promise<IncomingEmail> {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  const m: ParsedMail = await simpleParser(buf);
  const from = m.from?.value?.[0];
  let text = m.text?.trim() || "";
  if (!text && m.html) text = htmlToText(String(m.html));
  return {
    messageId: m.messageId || `no-id-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    fromName: from?.name || null,
    fromAddr: from?.address || null,
    subject: m.subject || "(no subject)",
    receivedAt: (m.date ?? new Date()).toISOString(),
    text,
    attachments: (m.attachments || [])
      .filter((a) => a.contentDisposition !== "inline" || a.contentType === "application/pdf" || a.contentType === "text/calendar")
      .map((a) => ({ filename: a.filename || "attachment", contentType: a.contentType, content: a.content })),
    raw: buf,
  };
}

function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Check the dedicated inbox for unread mail. Each new message is handed to `handle`;
 * it is only marked read once `handle` has finished, so nothing is lost if the app stops halfway.
 */
export async function pollInbox(handle: (mail: IncomingEmail) => Promise<void>): Promise<number> {
  if (!has.imap()) return 0;
  const client = new ImapFlow({
    host: config.imap.host,
    port: config.imap.port,
    secure: true,
    auth: { user: config.imap.user, pass: config.imap.password },
    logger: false,
  });
  let count = 0;
  await client.connect();
  const lock = await client.getMailboxLock(config.imap.mailbox);
  try {
    const uids = (await client.search({ seen: false }, { uid: true })) || [];
    for (const uid of uids) {
      const msg = await client.fetchOne(String(uid), { source: true }, { uid: true });
      if (!msg || !msg.source) continue;
      try {
        const mail = await parseRaw(msg.source);
        const seen = db.prepare("SELECT 1 FROM emails WHERE message_id = ?").get(mail.messageId);
        if (!seen) {
          await handle(mail);
          count++;
        }
        await client.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true });
      } catch (e) {
        log("mail", `couldn't handle message uid ${uid}:`, errMsg(e));
      }
    }
  } finally {
    lock.release();
    await client.logout().catch(() => {});
  }
  return count;
}
