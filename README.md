# I.M. Handy App — PLE REAP Medicine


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
- Open its **Console** tab, paste the whole of **`schema-console.sql`**
  (not `schema.sql`), click **Execute**. The **Tables** tab should now list
  11 tables.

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

### 6. Use it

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
