# Accreditation Platform

Replaces the Excel-and-WhatsApp accreditation process with one system. Admins upload each company's Excel file,
the Reviewer decides who attends and which zone they get, and Accreditors issue shirts and wristbands at the gate
while the team reconciles daily numbers. Built from the *Accreditation Platform — Product Requirements Document*
(Flytime Fest 2026, 20–25 December 2026).

## Quick start

Requires Node.js 22.13 or later. The database is SQLite through Node's built-in `node:sqlite`, so there is nothing else to install.

```bash
npm install
npm run build          # build the web app into dist/
npm run seed           # optional: demo users, event, zones and two sample company files
npm start              # http://localhost:3000
```

The seed creates these accounts, all with password `password123`:

| Role       | Email                  |
|------------|------------------------|
| Admin      | admin@example.com      |
| Reviewer   | reviewer@example.com   |
| Accreditor | gate1@example.com, gate2@example.com |
| Team Lead  | lead.production@example.com (Production, Security), lead.activation@example.com (Brand Activation) |

Without seeding, the first visit shows a setup screen that creates the first Admin and the event.

For development, `npm run dev` runs the API on :3000 with reload and the Vite dev server on :5173.

| Command | What it does |
|---|---|
| `npm test` | API tests covering the PRD acceptance examples |
| `npm run sample-files` | Writes a blank template and two sample company files to `samples/` |

### Configuration

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `DB_FILE` | `data/accreditation.db` | SQLite file |
| `EVENT_TZ` | `Africa/Lagos` | Time zone that decides "today" for the default event day and same-day undo |
| `SECURE_COOKIES` | unset | Set to `1` behind HTTPS |
| `SETUP_TOKEN` | unset | When set, the first-run setup screen requires this code |
| `BACKUP_DIR` | unset (`/data/backups` in Docker) | Write a database backup on start and every `BACKUP_HOURS` (24) hours |
| `BACKUP_KEEP` | `14` | Number of backups to keep |

## Roles

Every permission is checked on the server. Accreditors never receive removed, unzoned or unpublished people in their data.

| Capability | Team Lead | Accreditor | Reviewer | Admin |
|---|---|---|---|---|
| Configure event, days, groups, teams | – | – | – | ✓ |
| Upload a team file (preview, fix, confirm) | own teams | – | – | any team |
| Add a person (draft or submit), edit/withdraw until reviewed | own teams | – | – | any team |
| See approved people and daily status | own teams | – | – | ✓ |
| Create and define zones | – | – | ✓ | ✓ |
| Assign zone, remove or restore a person, publish | – | – | ✓ | ✓ |
| Search approved attendees | – | ✓ | read-only | ✓ |
| Mark shirt collected or attended | – | ✓ | – | ✓ |
| Reconciliation reports | – | own counts for today | ✓ | ✓ |
| Manage users, close days, reverse any check-in, audit log, full export | – | – | – | ✓ |

Each role lands on its own screen: the Admin on **Overview**, the Reviewer on **Review**, the Accreditor on **Accredit**,
the Team Lead on **My entries** (with **Add person**, **Approved** and **Daily status** tabs).

## How it works

**Teams.** Each person belongs to one team, for example Production or Security. A team sits inside an accreditation group, can mix people
from several companies (each person carries their own company), is usually run by a Team Lead, and has a **T-shirt required** switch. Turning it off clears the team's shirt sizes, hides the size field, shows **No T-shirt** on the gate card,
and leaves the team out of shirt counts. A team with people can be archived but not deleted.

**Team Leads.** When the Admin adds a Team Lead, they pick at least one team for that person to oversee. Each request the Team Lead makes is
checked on the server against those teams, so a change of teams takes effect on their next click. Drafts for teams that are taken away stay
with the Admin, on the team's page.

**Adding people one at a time.** Team Leads and Admins use **Add person**. It has the same fields as one row of the template, and possible
duplicates are shown while typing. An entry can be saved as a draft or submitted. Submitted people go to the team's **Individual entries**
submission in the review queue as Pending, labelled with who added them. The author can edit or withdraw the entry until the Reviewer zones
or removes the person. An Admin can also assign a zone on the form, which is logged as an override.

1. **Set up** (Admin): event name, days and their dates, and accreditation groups. *Staff* and *Partners & Sponsors* exist from the start. Invite users by email and role; the app gives you a one-time invite link to send them, because v1 has no mail server.
2. **Upload** (Admin or Team Lead): pick the team and drop in a company's `.xlsx`. The preview lists every row with its issues: missing name, unknown shirt size or work period, a name repeated in the file, or a name also submitted by another company. Fix the row in place, accept it as is, or skip it. Nothing is saved until you confirm. The original file is kept with the submission.
   A later file for the same team *adds to it*: people already in the team (same name and company) are updated and keep their zones, shirts and check-ins; everyone else is added as Pending. Nobody is removed or flagged for being left out of a later file. Team Leads can upload only to their own teams, and every upload goes to the Reviewer.
3. **Zones** (Reviewer): up to 10 by default (a setting). Each zone has a name, code, access definition and wristband. A zone that is in use can be retired but not deleted.
4. **Review** (Reviewer): the queue shows progress for each company. In the table you can filter by position, work period or status, assign zones inline or in bulk, and remove or restore people. Click a person's work period or days to change them. The **Note** button at the end of each row leaves a note for the Team Lead, who sees it in My entries once the person is approved or removed. Each of these edits is logged. **Publish** turns on only when nobody is Pending. Changes after publishing reach Accreditors immediately and are logged.
5. **Accredit** (Accreditor): built for one-handed phone use. Search shows results as you type. The card shows the zone and shirt size large, plus the access definition. *Shirt collected* can happen once per person. *Mark attended* can happen once per person per day; if two gates tap at the same moment, the second one sees who did it and when. A notice appears when someone arrives on a day they did not mark as available, and when their zone changed after a wristband was issued. Accreditors can undo their own action on the same day; after that, only an Admin can reverse it, with a reason. Admins can also add **walk-ups** with a reason and a zone.
6. **Reconcile** (Reviewer/Admin): each company row shows approved, accredited today, not yet accredited, shirts issued today and accredited to date. Event totals cover each day, unique people, shirts by size and wristbands by zone. Filter by group or company and export to CSV or Excel. **Close day** locks the day's totals and stops check-ins for that day; reopening it requires a reason.

Every upload, zone change, removal, restore, check-in, undo and reversal goes into the **audit log**, which database triggers make append-only.

## The Excel template

The importer reads the *FLYTIME ACCREDITATION – 2026* layout and tolerates small variations:

- A header block above the table with `TEAM` (for reference), `TEAM LEAD` and `CONTACT NUMBER`. The value can sit in a cell to the right or after a colon.
- A `COMPANY` column: every row names that person's company, and one file can hold several companies. A row without a company must be fixed or skipped; in the preview, **Fill them with** sets the company on all empty (or selected) rows at once.
- Everyone in a file goes into the team picked at upload. Sizes for No T-shirt teams are cleared at import.
- In the preview, **Clear a column** empties T-shirt size (or position, job description or work period) for the whole file, one team, or the selected rows. You can undo it until you confirm the upload, and it is logged once you do.
- A table header row with `NAME`, `COMPANY`, `POSITION`, `EVENT JOB DESCRIPTION`, `WORK PERIOD`, `T-SHIRT SIZE`, then one Yes/No column per event day (`20 Dec`, `20-Dec`, real dates, `Day 1`…). Day headers can also sit on the row under a merged `AVAILABILITY` heading.
- Shirt sizes are normalised to S, M, L, XL, XXL, XXXL (`2XL` becomes XXL). Work periods are normalised to *Before Event Only* or *Before & During Event*. Nigerian phone numbers are normalised to `+234…`.

**Upload → Download blank template** produces a template whose day columns match the configured event days.

## Decisions on the PRD's open questions (v1 defaults; easy to change)

- **Accreditor scope:** Accreditors see all groups.
- **Shirt size handed out:** recorded on the shirt flag. It defaults to the submitted size, and the Accreditor can change it before tapping.
- **Walk-ups:** only Admins can add them, with a team, a reason and a zone (F22).
- **Teams and companies:** a team can hold people from several companies; the company is recorded on each person. Reconciliation counts per company use each person's own company.
- **New people in a published submission** show as Pending and become visible to Accreditors as soon as they are zoned. Nobody needs to publish again.
- **Duplicate check for Team Leads:** a match outside their teams shows only the name, team and company.
- **Offline:** the app needs a connection. A weak-connection banner appears, and *Mark attended* retries once safely, so a retry never double-counts.
- **Data retention:** the Admin sets a retention date. Once it has passed, *Event → Delete personal data* replaces names and job details and deletes the stored files. Counts and the audit log are kept.
- **Days and time zone:** "today" uses `EVENT_TZ`. Accreditors can choose another day for dry runs, and the screen warns when the chosen day is not today.

## Project layout

```
server/
  index.js, app.js       HTTP server and route wiring
  db.js                  schema (SQLite) and transactions
  auth.js                sessions, password hashing, role checks
  importer.js            Excel parsing, validation, re-upload merge
  model.js               visibility rule and shared queries
  routes/                admin, review (zones/uploads/submissions), teams (teams/entries/Team Lead views), accredit, reports
  template.js, seed.js   template builder and demo data
client/src/              React app (Vite)
test/                    API tests (api.test.js: core PRD; teams.test.js: section 13 acceptance examples)
samples/                 blank template and two sample company files
```

## Deployment

See **[DEPLOY.md](DEPLOY.md)** for step-by-step hosting on your own domain: Docker and Caddy on a small VPS, with automatic
HTTPS and daily backups. In short:

```bash
cp .env.example .env   # set DOMAIN and SETUP_TOKEN
docker compose up -d --build
```
