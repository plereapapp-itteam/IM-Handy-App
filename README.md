# PLE REAP Medicine

One Worker, two apps, one D1 database.

| Path | App | Who |
|---|---|---|
| `/` | I.M. Handy | residents — open, enrol with a code |
| `/guild/` | Trainer's Guild | trainers — Cloudflare Access + file password |
| `/api/*` | the Worker | residents by code, trainers by Access |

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
    npx wrangler d1 create ple-reap          # paste database_id into wrangler.toml
    npx wrangler d1 execute ple-reap --remote --file=./schema.sql
    npx wrangler deploy

Then in the dashboard: **Workers & Pages → ple-reap → Settings → Domains**
add your hostname, and under **Zero Trust → Access** add a self-hosted
application covering the path `guild` plus `api/t` on that hostname.

## Deploying from GitHub

Either connect the repo under **Workers & Pages → ple-reap → Settings →
Build**, or keep `.github/workflows/deploy.yml` and set two repository
secrets: `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.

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
