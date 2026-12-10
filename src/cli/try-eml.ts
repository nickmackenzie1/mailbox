// Read a saved email and print what Mailbox would do with it — nothing is stored, sent or put on a calendar.
//   npm run try-eml -- path/to/message.eml [local|claude]
import fs from "node:fs";
import { parseRaw } from "../mail.js";
import { prepare, withClaude, withLocal } from "../extract.js";
import { db, type Kid } from "../db.js";

const [file, engine = "local"] = process.argv.slice(2);
if (!file) {
  console.error("usage: npm run try-eml -- message.eml [local|claude]");
  process.exit(1);
}
const mail = await parseRaw(fs.readFileSync(file));
const prep = await prepare(mail);
const kids = db.prepare("SELECT * FROM kids").all() as Kid[];
console.log(`"${mail.subject}" from ${mail.fromAddr}`);
console.log("attachments:", prep.used);
console.log(`needs vision: ${prep.needsVision}\nreading with ${engine}…\n`);
const t = Date.now();
const out = engine === "claude" ? await withClaude(mail, prep, kids, []) : await withLocal(mail, prep, kids, []);
console.log(JSON.stringify(out.result, null, 2));
console.log(`\n${((Date.now() - t) / 1000).toFixed(1)}s · ${out.tokensIn} in / ${out.tokensOut} out`);
