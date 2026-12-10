import { config, has } from "./config.js";
import { createServer } from "./server.js";
import { start } from "./scheduler.js";
import { log } from "./log.js";

const app = createServer();
app.listen(config.port, () => {
  log("mailbox", `listening on :${config.port}${config.dryRun ? " (DRY RUN — no calendar writes or texts)" : ""}`);
  const missing = [
    !has.imap() && "inbox (IMAP_USER/IMAP_PASSWORD)",
    !has.claude() && "Claude (ANTHROPIC_API_KEY)",
    !has.calendar() && "calendar (CALDAV_USER/CALDAV_PASSWORD)",
    !has.sms() && "texts (TWILIO_*)",
  ].filter(Boolean);
  if (missing.length) log("mailbox", "not set up yet:", missing.join(", "));
  start();
});
