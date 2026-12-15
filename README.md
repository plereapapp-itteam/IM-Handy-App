# PLE REAP Medicine

One Worker, two apps, one D1 database.

| Path | App | Who |
|---|---|---|
| `/` | I.M. Handy | residents — open, enrol with a code |
| `/guild/` | Trainer's Guild | trainers — the trainer password |
| `/api/*` | the Worker | residents by code, trainers by password |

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

Then in the dashboard: **Workers & Pages → your Worker → Settings → Domains**
add your hostname.

## Trainer password

Trainers sign in with one password. Set it as a secret on the Worker
(**Settings → Variables and Secrets → Add → type Secret**), named
`TRAINER_PASSWORD`, or from a terminal:

    npx wrangler secret put TRAINER_PASSWORD

Give it the same value as the password that unlocks the Guild file, and
unlocking the Guild signs the trainer in to the server as well. If the two
differ, the Residents & Live Exam plate asks for the trainer password
separately. Changing the secret signs every trainer out. Cloudflare Access
is not needed; if it is ever added, its sign-in is accepted too.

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

## Student numbers

Every resident gets a permanent sequential student number — `0001`, `0002`,
… `0100`, and past `9999` it simply keeps counting. It is issued by the
database when the account is created. There is no field to type it into,
and nothing in the app can change it afterwards: renaming, disabling,
re-enabling, archiving or extending an account all leave it where it is.

It is **not** an access code. The access code is the secret a resident
types into I.M. Handy once; the student number is a public roll number you
can read out in class. They are separate columns and neither is derived
from the other.

### Updating a database that already has residents

Run this **once**:

```
wrangler d1 execute ple-reap --remote --file=./migrate_student_no.sql
```

It adds the new columns, numbers the residents already enrolled in the
order they were enrolled, and sets the sequence to continue from the
highest number issued. Access codes, names, academic records, OSCE
sittings, papers and activity history are not touched.

Run it twice and it stops with `duplicate column name: student_no` and
changes nothing — that error means it has already been applied. A fresh
database does not need it; `schema.sql` already has the columns.

Take a backup first if you want one:

```
wrangler d1 export ple-reap --remote --output=backup-before-student-no.sql
```

### How a number cannot be issued twice

Allocation is a single `INSERT … ON CONFLICT DO UPDATE … RETURNING`
against a `counters` row, which SQLite applies atomically, so two
enrolments arriving in the same instant cannot read the same value. Bulk
enrolment takes the whole block in one statement for the same reason.
There is a `UNIQUE` index on `student_no` as a second line of defence.

The counter is a stored row rather than `MAX(student_no) + 1`, because
the rule is *continue from the highest ever issued*, not *from the
highest still present*: deleting a resident must not hand their number to
the next one. For the same reason a number is burned, not recycled, if
the insert that follows it fails. Gaps in the sequence are therefore
expected and correct.
