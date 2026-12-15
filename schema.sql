-- PLE REAP Medicine · D1 schema
-- Residents are identified by a code the trainer issues. Trainers are
-- identified by Cloudflare Access, which puts their email in a header the
-- Worker trusts because Access signs it and the route is behind Access.

PRAGMA foreign_keys = ON;

-- ---------------------------------------------------------------- people
CREATE TABLE IF NOT EXISTS residents (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  code        TEXT NOT NULL UNIQUE,          -- what the resident types once
  student_no  INTEGER UNIQUE,                -- permanent, sequential, never reused
  name        TEXT NOT NULL,
  email       TEXT,
  year        TEXT,                          -- legacy R1/R2/R3; no longer written
  cohort      TEXT,                          -- academic year: "2026-27"
  institution TEXT,
  trial_hours INTEGER,                       -- set = trial account; null = full
  archived_at INTEGER,                       -- soft delete; null = on the roster
  expires_at  INTEGER,                       -- null on a trial until first use
  remarks     TEXT,
  active      INTEGER NOT NULL DEFAULT 1,
  created_by  TEXT,                          -- trainer email
  created_at  INTEGER NOT NULL,
  last_seen   INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS residents_student_no ON residents (student_no);

/* The student-number sequence.
 *
 * It lives in its own row rather than being derived from MAX(student_no),
 * because the rule is "continue from the highest ever issued", not "from
 * the highest still present". Deleting a resident must not hand their
 * number to the next one.
 *
 * Allocation is a single UPSERT ... RETURNING, which SQLite executes
 * atomically, so two enrolments arriving at the same moment cannot read
 * the same value. Bulk allocation takes a block in one statement for the
 * same reason. */
CREATE TABLE IF NOT EXISTS counters (
  name  TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_res_cohort ON residents(cohort, active);

-- --------------------------------------------------------- progress (KV)
-- One row per resident per stored key. I.M. Handy keeps its state in
-- localStorage under one prefix; this mirrors those keys rather than
-- rewriting twenty-five plates to each speak their own API.
CREATE TABLE IF NOT EXISTS progress (
  resident_id INTEGER NOT NULL REFERENCES residents(id) ON DELETE CASCADE,
  k           TEXT NOT NULL,
  v           TEXT NOT NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (resident_id, k)
);
CREATE INDEX IF NOT EXISTS ix_prog_upd ON progress(resident_id, updated_at);

-- An append-only stream of what a resident did, for the Activity Monitor.
-- Progress says where they are; this says when they moved.
CREATE TABLE IF NOT EXISTS events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  resident_id INTEGER NOT NULL REFERENCES residents(id) ON DELETE CASCADE,
  plate       TEXT NOT NULL,                 -- which plate it happened on
  kind        TEXT NOT NULL,                 -- opened | finished | scored | ...
  detail      TEXT,                          -- JSON
  score       REAL,                          -- when the event carries one
  max         REAL,
  at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_ev_res  ON events(resident_id, at DESC);
CREATE INDEX IF NOT EXISTS ix_ev_time ON events(at DESC);
CREATE INDEX IF NOT EXISTS ix_ev_kind ON events(plate, kind, at DESC);

-- ------------------------------------------------------------------ OSCE
-- One row per station run. cand is the candidate packet: the only part of
-- the station the resident may see. The examiner's material stays in the
-- Guild and reaches the resident one feed row at a time.
CREATE TABLE IF NOT EXISTS osce_sessions (
  id          TEXT PRIMARY KEY,              -- uuid
  resident_id INTEGER NOT NULL REFERENCES residents(id) ON DELETE CASCADE,
  trainer     TEXT NOT NULL,
  station_id  TEXT,
  station_no  TEXT,
  cand        TEXT NOT NULL,                 -- JSON candidate packet
  phase       TEXT NOT NULL DEFAULT 'door',  -- door | open | closed
  note        TEXT,
  started_at  INTEGER,
  ends_at     INTEGER,
  created_at  INTEGER NOT NULL,
  closed_at   INTEGER,
  score       REAL,
  max         REAL
);
CREATE INDEX IF NOT EXISTS ix_os_res ON osce_sessions(resident_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_os_ph  ON osce_sessions(phase, created_at DESC);

-- What the examiner has released, in the order they released it.
CREATE TABLE IF NOT EXISTS osce_feed (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id  TEXT NOT NULL REFERENCES osce_sessions(id) ON DELETE CASCADE,
  item_id     TEXT NOT NULL,                 -- hand:2, prompt:0, held:0
  kind        TEXT NOT NULL,
  label       TEXT,
  body        TEXT,
  when_txt    TEXT,
  at          INTEGER NOT NULL,
  UNIQUE (session_id, item_id)
);

-- What the resident recorded against each task.
CREATE TABLE IF NOT EXISTS osce_tasks (
  session_id  TEXT NOT NULL REFERENCES osce_sessions(id) ON DELETE CASCADE,
  idx         INTEGER NOT NULL,
  done        INTEGER NOT NULL DEFAULT 0,
  text        TEXT,
  at          INTEGER,
  PRIMARY KEY (session_id, idx)
);

-- The examiner's checklist marks.
CREATE TABLE IF NOT EXISTS osce_marks (
  session_id  TEXT NOT NULL REFERENCES osce_sessions(id) ON DELETE CASCADE,
  item_key    TEXT NOT NULL,
  label       TEXT,
  score       REAL NOT NULL DEFAULT 0,
  max         REAL NOT NULL DEFAULT 0,
  note        TEXT,
  PRIMARY KEY (session_id, item_key)
);

-- ------------------------------------------- objective response items
CREATE TABLE IF NOT EXISTS papers (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  trainer     TEXT NOT NULL,
  minutes     INTEGER,
  opens_at    INTEGER,
  closes_at   INTEGER,
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS paper_items (
  paper_id    TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
  idx         INTEGER NOT NULL,
  stem        TEXT NOT NULL,
  options     TEXT NOT NULL,                 -- JSON array
  key_idx     INTEGER NOT NULL,
  rationale   TEXT,
  domain      TEXT,                          -- cognitive domain
  sub         TEXT,                          -- subspecialty
  topic       TEXT,
  PRIMARY KEY (paper_id, idx)
);

CREATE TABLE IF NOT EXISTS paper_assign (
  paper_id    TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
  resident_id INTEGER NOT NULL REFERENCES residents(id) ON DELETE CASCADE,
  status      TEXT NOT NULL DEFAULT 'set',   -- set | started | submitted
  started_at  INTEGER,
  submitted_at INTEGER,
  score       REAL,
  max         REAL,
  PRIMARY KEY (paper_id, resident_id)
);
CREATE INDEX IF NOT EXISTS ix_pa_res ON paper_assign(resident_id, status);

CREATE TABLE IF NOT EXISTS paper_answers (
  paper_id    TEXT NOT NULL,
  resident_id INTEGER NOT NULL,
  idx         INTEGER NOT NULL,
  choice      INTEGER,
  correct     INTEGER,
  ms          INTEGER,
  PRIMARY KEY (paper_id, resident_id, idx),
  FOREIGN KEY (paper_id, resident_id)
    REFERENCES paper_assign(paper_id, resident_id) ON DELETE CASCADE
);

/* What the Code Room beta panel sends. Written before the email is
 * attempted, so a note survives even when mail delivery fails. */
CREATE TABLE IF NOT EXISTS feedback (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER NOT NULL,
  area       TEXT,
  sender     TEXT,
  body       TEXT NOT NULL,
  agent      TEXT,
  ip         TEXT
);
CREATE INDEX IF NOT EXISTS feedback_at ON feedback (created_at DESC);
