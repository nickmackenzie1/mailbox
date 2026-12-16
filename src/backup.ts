// Nightly copy of the database, so a dead disk or a bad update doesn't lose the family's history.
// Point BACKUP_DIR at a folder on the NAS (see README) and the NAS's own offsite backup covers it.
import fs from "node:fs";
import path from "node:path";
import { DateTime } from "luxon";
import { config } from "./config.js";
import { db, getSetting, setSetting } from "./db.js";
import { log, errMsg } from "./log.js";

const KEEP = 14;
export const backupDir = () => process.env.BACKUP_DIR?.trim() || path.join(config.dataDir, "backups");

/** Make a backup now. SQLite's online backup is safe while Mailbox is running. */
export async function backupNow(): Promise<string> {
  const dir = backupDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `mailbox-${DateTime.now().setZone(config.tz).toFormat("yyyy-LL-dd-HHmm")}.db`);
  await db.backup(file);
  // Keep the newest few; delete older Mailbox backups only.
  const old = fs.readdirSync(dir).filter((f) => /^mailbox-\d{4}-\d{2}-\d{2}-\d{4}\.db$/.test(f)).sort().reverse().slice(KEEP);
  for (const f of old) fs.rmSync(path.join(dir, f), { force: true });
  setSetting("last_backup_at", new Date().toISOString());
  setSetting("last_backup_error", "");
  return file;
}

/** Once a day, after 3am. Called every minute by the scheduler. */
export async function nightlyBackup() {
  const now = DateTime.now().setZone(config.tz);
  if (now.hour < 3) return;
  const today = now.toISODate()!;
  if (getSetting("last_backup_day") === today) return;
  setSetting("last_backup_day", today); // once a day, even if it fails (the error shows in Setup)
  try {
    const file = await backupNow();
    log("backup", `saved ${path.basename(file)}`);
  } catch (e) {
    setSetting("last_backup_error", errMsg(e));
    log("backup", "failed:", errMsg(e));
  }
}
