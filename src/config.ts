// All settings come from environment variables (see .env.example).
// Things the family edits day to day (kids, phone numbers, digest times) live in the database instead.

function env(name: string, fallback = ""): string {
  return process.env[name]?.trim() || fallback;
}
function num(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && process.env[name] !== "" && process.env[name] !== undefined ? v : fallback;
}
function bool(name: string, fallback = false): boolean {
  const v = process.env[name]?.toLowerCase();
  if (v === undefined || v === "") return fallback;
  return ["1", "true", "yes", "on"].includes(v);
}

export const config = {
  port: num("PORT", 8686),
  dataDir: env("DATA_DIR", "./data"),
  tz: env("TZ", "America/Toronto"),
  uiPassword: env("UI_PASSWORD"),
  // When on, nothing is written to the calendar and no texts are sent — everything is logged instead.
  dryRun: bool("DRY_RUN"),

  imap: {
    host: env("IMAP_HOST", "imap.gmail.com"),
    port: num("IMAP_PORT", 993),
    user: env("IMAP_USER"),
    password: env("IMAP_PASSWORD"),
    mailbox: env("IMAP_MAILBOX", "INBOX"),
    pollSeconds: num("POLL_SECONDS", 120),
  },

  anthropic: {
    apiKey: env("ANTHROPIC_API_KEY"),
    model: env("CLAUDE_MODEL", "claude-sonnet-5-5"),
  },

  ollama: {
    url: env("OLLAMA_URL", "http://host.containers.internal:11434"),
    model: env("OLLAMA_MODEL", "hf.co/unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M"),
    numCtx: num("OLLAMA_NUM_CTX", 16384),
  },

  caldav: {
    url: env("CALDAV_URL", "https://caldav.icloud.com"),
    user: env("CALDAV_USER"),
    password: env("CALDAV_PASSWORD"),
    calendar: env("CALDAV_CALENDAR", "Kids"),
  },

  twilio: {
    accountSid: env("TWILIO_ACCOUNT_SID"),
    authToken: env("TWILIO_AUTH_TOKEN"),
    from: env("TWILIO_FROM"),
  },
};

export const has = {
  imap: () => !!(config.imap.user && config.imap.password),
  claude: () => !!config.anthropic.apiKey,
  ollama: () => !!(config.ollama.url && config.ollama.model),
  calendar: () => !!(config.caldav.user && config.caldav.password),
  sms: () => !!(config.twilio.accountSid && config.twilio.authToken && config.twilio.from),
};
