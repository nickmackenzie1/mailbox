# Mailbox

A room in the House. Mailbox reads the emails from the kids' schools, daycare, programs and sports. It puts the dates on a shared iCloud calendar and texts both parents when something needs doing.

```
school / team / program emails
        │  (auto-forwarded from both our inboxes)
        ▼
  dedicated Gmail  ──IMAP──►  Mailbox (on the box, next to Ollama)
                                 │
              ┌──────────────────┼───────────────────┐
              ▼                  ▼                   ▼
   local Qwen (Ollama)      Claude (flyers,     "Check" list in the app
   (most emails)            scans, unsure)      (anything it isn't sure of)
                                 │
              ┌──────────────────┴───────────────────┐
              ▼                                      ▼
   iCloud "Kids" calendar                   Twilio texts to both phones
   (shared, both iPhones)                   alerts · evening · week ahead
```

## What it does

- **Reads every email** sent to its inbox, including PDF newsletters, flyer images and `.ics` invites. It writes a one-line summary, works out which kid the email is about, and pulls out events, deadlines, forms, payments and things to bring.
- **Runs on the box**, beside Ollama. When the box is off, new mail just sits unread in the Gmail inbox and gets picked up as soon as it boots, so nothing is lost, only delayed.
- **Picks who reads it.** Hybrid mode is the default:
  - Most emails are read by the local model on the box (Qwen4 through Ollama), so they never leave the house.
  - Claude takes an email when it has an image flyer or a scanned PDF, or when the local model isn't sure about a date. If Ollama itself is down while Mailbox is up, Claude takes over after 15 minutes.
  - The app shows who read each email and how many emails went each way this month.
- **Adds to the calendar** when it's confident (80% by default, adjustable). Anything else goes to **Check**, where you can add, fix or skip it with one tap.
- **Spots repeats and changes.** A third reminder about picture day isn't added again. A "swim moved to 6:15" email moves the existing event instead of adding a second one.
- **Texts you:**
  - right away when something is due within about a week (held during quiet hours, 9pm–7am by default). Snow days and closures can come through from 5:30am.
  - a school-day **morning text** at 7am: what to bring, what's due today, and "No school today — PA day"
  - an evening "Tomorrow:" text, which also nudges about anything due that isn't marked done yet
  - a Sunday week-ahead text
  - "Registration opens in 10 min" when a program's sign-up is about to open
- **Keeps a to-do list.** Forms, payments and things to bring get a checkbox, and nudges stop once one is ticked.
- **Lets you text it back:**
  - `DONE 12`: mark it done
  - `ADD 14` / `SKIP 14`: for things it wasn't sure about
  - `ME 9`: you're taking them
  - `TODO`: what's not done
  - anything else is a question, e.g. "what's on Thursday?"

  Mailbox asks Twilio for replies every minute, so the box never has to be reachable from the internet.
- **Learns from your fixes.** Change which kid an email was about and that sender is remembered. From any email you can also choose "always about Alex" or "always ignore".
- **Follows the school's own calendar.** Mailbox reads a configured school calendar Subscribe link every night:
  - PA days, holidays and breaks go on the calendar as "No school".
  - If the school moves a date, the event moves too.
  - Other school events, like SAC meetings and webinars, go to Check (or are ignored, if you choose that).

  You can also upload an `.ics` file or a board PDF, and there's a built-in 2026–27 list as a fallback. Weekly things like skating become one repeating event.
- **Pool.** The family drop-in swims (Public, Toonie, Parent & Tot, Leisure) from a configured recreation schedule go on their own "Pool" calendar as weekly events, with the pre-register link. The page is checked daily, and when a new season's schedule goes up, Claude reads the picture and the calendar is redone. You can also ask by text: "when's public swim Saturday?"
- **Who's taking them.** Tap a name on an event, or text `ME 9`. If someone adds their own iCloud login in Setup (read-only), Mailbox warns when the driver is busy then, or when everyone is.

## Setup (one time)

### 1. A dedicated inbox
1. Make a new Gmail, e.g. `family.mailbox@example.com`. Turn on 2-Step Verification, then create an **app password** (Google Account → Security → App passwords). That goes in `IMAP_PASSWORD`.
2. In **your** Gmail and **your wife's**, set up forwarding: Settings → *Forwarding and POP/IMAP* → *Add a forwarding address* → the Mailbox Gmail. Google emails a confirmation code to the Mailbox Gmail; sign into it once to grab the code.
3. Still in each of your Gmails, make a filter (*Settings → Filters → Create*):
   - From: `@yourschoolboard.ca OR @yourswimclub.ca OR teamsnap.com`, using your real senders. Add more as new ones show up.
   - Action: **Forward to** the Mailbox address. Leave "Skip the inbox" off, so you still get the originals.
4. Give the Mailbox address directly to coaches and programs that take a second contact email.

### 2. The calendar (iCloud)
1. On your iPhone, in Calendar, go to *Calendars → Add Calendar*. Name it **Kids**, then tap ⓘ → *Add Person* → your wife. She accepts, and it's on her phone too. Do the same for a second calendar called **Pool**, for the swim schedule.
2. At account.apple.com → *Sign-In and Security* → *App-Specific Passwords*, make one called "Mailbox". Put your Apple ID email in `CALDAV_USER` and that password in `CALDAV_PASSWORD`.
3. Configure the school feed and recreation schedule URLs in Setup. After it's running: **Setup → Find my calendars** should list "Kids".

### 3. Snow days
Sign up for your local transportation provider's bus status alerts in their Student Portal, using the Mailbox address (or forward the alerts to it). Put the bus route in the kid's details in Setup. Cancellations and closures are treated as urgent.

### 4. Texts (Twilio)
Make a Twilio account and get a Canadian number. Put the Account SID, Auth Token and the number (e.g. `+16135550123`) in `.env`. While the account is still a trial, Twilio only texts numbers you've verified with them, so verify both phones or upgrade.

### 5. The local model
In Konsole on the box:
```
ollama pull hf.co/unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M
```
Mailbox reaches Ollama through `host.containers.internal:11434`, the same way your other containers reach host services. No extra ports are needed.

### 6. Run it on the box (Arcane)
1. Make the folders: `mkdir -p ~/stacks/mailbox/data`
2. In Arcane, create a project called **mailbox** from `compose.yaml` and put the `.env` contents in its env file.
3. Open the port for your phones and PC: `firewall-cmd --permanent --add-port=8686/tcp && firewall-cmd --reload`
4. Make sure containers come back after a reboot: `systemctl --user enable --now podman-restart.service`. This handles containers with `restart: always`.

Open `http://YOUR_SERVER_IP:8686` (or add `mailbox.example.invalid` to Caddy). In **Setup**, add the kids (name plus school, grade, teacher, teams), add both phones, and send a test text.

Leave `DRY_RUN=1` for the first few days. Everything still gets read and shows up in the app, but nothing touches the calendar and texts are only logged. When the results look right, set `DRY_RUN=0` and restart.

Set `UI_PASSWORD` and use Mailbox through Caddy over HTTPS. Without a password, anything on your network can change it, and Ask and phone notifications need one. The container health check uses `/healthz`, which needs no password.

### 7. Backups
Every night after 3am, Mailbox saves a copy of its database and keeps the last 14. By default the copies go in `data/backups`, which is on the same disk, so point them at the NAS instead:
1. On the NAS, make a shared folder (e.g. `mailbox-backups`) and allow NFS from the box's IP, read/write.
2. On the box, mount it like the photos share, e.g. at `/var/mnt/mailbox-backups`.
3. In the compose file, add the volume `/var/mnt/mailbox-backups:/backups`. In `.env`, add `BACKUP_DIR=/backups`.

The NAS's own offsite backup then covers it. Setup shows the last backup and has a **Back up now** button. To restore, stop Mailbox, copy a backup over `data/mailbox.db`, and start it again.

## Trying it on an email

- **In the app:** go to Mail and drop a saved `.eml` on the box at the top. In Gmail, *⋮ → Download message* saves one.
- **From the command line** (only prints the result, nothing is saved or sent):
  ```
  npm run try-eml -- school-newsletter.eml local
  npm run try-eml -- school-newsletter.eml claude
  ```

## Development
```
npm install
cp .env.example .env
npm run dev          # http://localhost:8686
npm run typecheck
```
Pushing to `main` builds `ghcr.io/nickmackenzie1/mailbox:latest`.

## New senders
Anyone can email the Mailbox address, so mail from a sender you haven't approved before can't add to the calendar or text you its own words. Its items go to **Check**. If it looks urgent, you get a plain "a new sender sent something, open Check" text. Approve anything from that sender, or tap **Trust this sender** on the email, and their mail works normally from then on. Senders whose mail was already on your calendar are trusted automatically. To turn this off, go to Setup → How it works → "Treat it like any other mail".

## Privacy notes
- Kids' details stay in this app's database. Keep them to first names, school, grade, teacher and teams.
- Emails read on the box never leave the house. Emails sent to Claude go to Anthropic's API.
- SMS isn't encrypted and Twilio sees the text, so alerts use first names only and stay short.
