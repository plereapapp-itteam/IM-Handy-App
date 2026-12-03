# I.M. Handy App — PLE REAP Medicine
1
One Cloudflare Worker, two apps, one D1 database.

| Path | App | Who |
|---|---|---|
| `/` | I.M. Handy | residents — enrol with a code |
| `/guild/` | Trainer's Guild | trainers — Cloudflare Access + file password |
| `/api/*` | the Worker | residents by code, trainers by verified Access token |

Names used everywhere:

| Thing | Name |
|---|---|
| GitHub repo | `IM-Handy-App` (private) |
| Cloudflare Worker | `im-handy-app` |
| D1 database | `im-data-base` |

---

## Setup — do these in order, once

### 1. Create the D1 database (Cloudflare)

dash.cloudflare.com → **Storage & Databases → D1 SQL Database → Create**
→ name `im-data-base` → Create.

- Copy its **Database ID**.
- No need to create tables: the Worker does it on first use.

### 2. Put the Database ID in, BEFORE uploading

Open `wrangler.toml` in Notepad. Replace
`PASTE_YOUR_NEW_D1_DATABASE_ID_HERE` with the Database ID. Save.

Doing this before the upload means the files go up once and never clash.

### 3. Push to GitHub — once

github.com → **New repository** → `IM-Handy-App` → **Private** → no README
→ Create. Then upload with **GitHub Desktop** (the web uploader stops at
100 files): File → Add local repository → this folder → create repository
→ Publish (keep "private" ticked).

Do **not** turn on GitHub Pages, and do **not** add a
`.github/workflows` file. Cloudflare does the deploying.

### 4. Connect the repo to a Worker (Cloudflare)

**Workers & Pages → Create → Import a repository** → pick `IM-Handy-App`.

- Project name: `im-handy-app`
- Build command: *(empty)*
- Deploy command: `npx wrangler deploy`

Save and deploy. Every commit to `main` now deploys by itself.

Check: open `https://im-handy-app.<your-subdomain>.workers.dev/api/health`
→ `{"ok":true,"residents":0}`.

### 5. Lock the Trainer's Guild (Cloudflare Access)

1. **Zero Trust → Access → Applications → Add → Self-hosted**.
2. Hostname: `im-handy-app.<your-subdomain>.workers.dev`, added twice —
   path `guild` and path `api/t`. (Add your own domain the same way if you
   use one.)
3. Policy: **Allow → Include → Emails** → your trainers' emails. Save.
4. Copy the **AUD tag** (app → Overview) and the **team domain**
   (Zero Trust → Settings → Custom Pages).
5. On GitHub, edit `wrangler.toml` `[vars]` → `ACCESS_TEAM_DOMAIN` and
   `ACCESS_AUD` → **Commit directly to the main branch**. It redeploys.

6. Add the Guild password as a secret: **im-handy-app → Settings →
   Variables and Secrets → Add → Type: Secret**, name `GUILD_PASSWORD`,
   value = the Guild password. Trainers signed in through Access are then
   let in without typing it; the file still asks for it if opened anywhere
   else.

Until step 5 is done, `/guild/` refuses everyone. That is on purpose.

### 6. Enrollment and the Trainer Dashboard

The database tables are created and upgraded **by the Worker itself** the
first time anything calls `/api/…`. Running `schema-console.sql` by hand is
no longer needed (it is kept only for reference).

- **Roles.** Administrator, Trainer, Resident. The first trainer to open the
  Guild becomes administrator unless `ADMIN_EMAILS` in `wrangler.toml` names
  someone. Administrators add trainers (Dashboard → Trainers); each trainer
  also needs their email in the Cloudflare Access policy.
- **Access codes.** Guild → 🎓 Dashboard → *Enrollment access codes* →
  Generate code (optional label, cohort, year, max uses, expiry). Deactivate
  or reactivate any time.
- **Residents enroll.** I.M. Handy → *Enroll as Resident* → access code, full
  name, email, year level, institution, mobile. They get a personal resident
  code for signing in on other devices, and are assigned to the code's
  trainer on the server.
- **Trainers see only their own residents**; administrators see everyone and
  can move a resident to another trainer. Every enrollment and change to
  codes, residents and trainers is in the audit log.
- **Progress** is computed in the resident's app the same way as My Progress
  (chapters read, MCQ tests, Topic Bosses, study plan) and synced at most once
  a minute; finished tests and boss wins appear in the activity feed.

### 7. Use it

1. `/guild/` → sign in → add a resident → you get a code like `RV57-C5QW`.
2. Resident opens `/` → enters the code → progress syncs to D1.
3. See the data any time: D1 → Console →
   `SELECT name, code, last_seen FROM residents;`

---

## If a build fails

- Open **im-handy-app → Deployments → the failed build** and read the
  `[ERROR]` line.
- **Retry build** re-runs the *same old commit*. After fixing a file, make
  a new commit instead.
- Lines starting with `<<<<<<<`, `=======`, `>>>>>>>` are leftover merge
  conflicts: delete them.

## Files

    wrangler.toml          Worker + assets + D1 binding + Access settings
    package.json           wrangler 4
    schema-console.sql     the database, for pasting into the D1 Console
    schema.sql             same, with comments (used by the local test server)
    src/index.js           the Worker: /api/*, everything else is a file
    public/index.html      I.M. Handy
    public/p/*.b64         plate payloads
    public/img/*           images
    public/sync.js         resident side: progress sync, OSCE live link
    public/guild/          Trainer's Guild
    public/guild-api.js    trainer side: roster, live exam, monitor
    dev/server.mjs         local test server (node:sqlite), never deployed

## Local test (optional)

    node dev/server.mjs      # http://localhost:8790

Runs the real Worker against SQLite. It accepts an `x-dev-trainer` header
in place of Access; the deployed Worker never does.
