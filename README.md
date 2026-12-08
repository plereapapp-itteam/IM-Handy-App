# PLE REAP Medicine

One Worker, two apps, one D1 database.

| Path | App | Who |
|---|---|---|
| `/` | I.M. Handy | residents — open, enrol with a code |
| `/guild/` | Trainer's Guild | trainers — Cloudflare Access + file password |
| `/api/*` | the Worker | residents by code, trainers by Access |
| `/api/feedback` | the Worker | open to anyone: the Code Room suggestion box |

## Layout

    wrangler.toml          Worker + assets + D1 binding
    schema.sql             the database
    src/index.js           the Worker: /api/* , everything else is an asset
    public/index.html      I.M. Handy shell
    public/p/*.b64         payloads, fetched when a plate opens
    public/img/*           images
    public/sync.js         resident side: mirrors progress, OSCE live link
    public/guild/          Trainer's Guild
    public/guild-api.js    trainer side: roster, live exam, monitor
    dev/server.mjs         local harness (node:sqlite), never deployed

## First-time setup

    npm i -D wrangler
    npx wrangler login
    npx wrangler d1 create ple-reap          # paste database_id into wrangler.toml
    npx wrangler d1 execute ple-reap --remote --file=./schema.sql
    npx wrangler deploy

`schema.sql` is written with `CREATE TABLE IF NOT EXISTS`, so running it
again on an existing database adds what is missing and leaves the rest
alone. Run it after any update that adds a table.

Then in the dashboard: **Workers & Pages → ple-reap → Settings → Domains**
add your hostname, and under **Zero Trust → Access** add a self-hosted
application covering the path `guild` plus `api/t` on that hostname.

## Feedback mail

The Code Room's suggestion box posts to `/api/feedback`. The Worker writes
the row to the `feedback` table first, then asks Cloudflare to mail it.
The row is written first on purpose: mail can fail for reasons outside
this Worker, and a suggestion that reached D1 is not lost when it does.
The reply says which of the two happened, so the page never tells anyone
an email was sent when it was not.

Cloudflare delivers **free** to an address verified as a destination in
your own Email Routing, on the Workers Free plan. Any other recipient
needs a paid plan. So before this sends anything:

**Email → Email Routing → Destination addresses** — add
`contactus@ple-reap.site` and click the link in the confirmation mail.

Until that is done, feedback still lands in D1 and you read it with:

    npx wrangler d1 execute ple-reap --remote \
      --command="SELECT created_at, sender, body FROM feedback ORDER BY id DESC LIMIT 20"

To send from a different address, change `FEEDBACK_TO` in `wrangler.toml`
and the `destination_address` on the `[[send_email]]` binding, and verify
that address too.

The single-file build has no Worker behind it, so there the Submit button
hands the message to the reader's mail app instead. That is not a
fallback that can be removed: a page with no server cannot put a message
in anyone's inbox by itself.

## Updating an existing deployment

`wrangler.toml` is the one file that holds something only your account
knows: the `database_id`. It ships with a placeholder, so **do not copy a
fresh download over a working folder without putting your id back**. The
deploy fails if you do, and the GitHub workflow now says so in as many
words rather than letting wrangler fail obscurely.

    wrangler d1 list        # the id for ple-reap, if you need it again

Everything else can be replaced wholesale.

## Deploying from GitHub

Either connect the repo under **Workers & Pages → ple-reap → Settings →
Build**, or keep `.github/workflows/deploy.yml` and set two repository
secrets: `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.

The workflow uses `cloudflare/wrangler-action@v4` and pins
`wranglerVersion: "4"`. Version 3 of the action installs wrangler 3.90.0
by default, which is old enough to reject this `wrangler.toml` over
`run_worker_first` and the `send_email` binding — the deploy fails with a
bare exit code 1 while the same command works by hand, because `npx
wrangler` locally fetches the current release.

The API token needs **Workers Scripts: Edit**, **D1: Edit** and **Account
Settings: Read**. A token with only the first deploys by hand but fails on
the D1 binding.

## Running it locally

    DB_FILE=/tmp/d1.sqlite node dev/server.mjs      # http://localhost:8790

The harness runs the real Worker against `node:sqlite` with a small D1
shim, so the API can be exercised without wrangler. It honours an
`x-dev-trainer` header in place of Access; nothing in production does.

## How the pieces talk

A resident enrols once with the code their trainer issued. From then on
`sync.js` mirrors everything the apps already keep in localStorage to
`progress`, posts milestones to `events`, and polls the station the
examiner is running. Nothing in the examinee's app was rewritten for this:
it already read `imlbuild26.osce.live`, so the sync writes that key and the
existing screen reacts.

The examiner's material never reaches the resident's browser until it is
released. The answer key of a paper never reaches it at all.
