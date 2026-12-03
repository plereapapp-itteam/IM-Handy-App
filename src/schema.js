/* PLE REAP Medicine · database schema, applied by the Worker itself.
 *
 * Each step runs once, in order, and the step reached is kept in the meta
 * table. Every statement is safe to repeat (IF NOT EXISTS, or an ALTER whose
 * "duplicate column" error is ignored), so two Workers starting at the same
 * moment cannot break anything.
 *
 * Step 1 is the original schema. Step 2 adds trainers and roles, enrollment
 * access codes, the trainer each resident belongs to, progress summaries and
 * the audit log. Step 3 adds the Guild's own trainer sign-in: password
 * hashes, sign-in sessions and failed-attempt records for rate limiting.
 * Step 4 lets a trainer sign in with a password alone: each password has a
 * unique lookup hash that finds its account.
 */
export const STEPS = [
  [
      "CREATE TABLE IF NOT EXISTS residents ( id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL, year TEXT, cohort TEXT, active INTEGER NOT NULL DEFAULT 1, created_by TEXT, created_at INTEGER NOT NULL, last_seen INTEGER )",
      "CREATE INDEX IF NOT EXISTS ix_res_cohort ON residents(cohort, active)",
      "CREATE TABLE IF NOT EXISTS progress ( resident_id INTEGER NOT NULL REFERENCES residents(id) ON DELETE CASCADE, k TEXT NOT NULL, v TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (resident_id, k) )",
      "CREATE INDEX IF NOT EXISTS ix_prog_upd ON progress(resident_id, updated_at)",
      "CREATE TABLE IF NOT EXISTS events ( id INTEGER PRIMARY KEY AUTOINCREMENT, resident_id INTEGER NOT NULL REFERENCES residents(id) ON DELETE CASCADE, plate TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT, score REAL, max REAL, at INTEGER NOT NULL )",
      "CREATE INDEX IF NOT EXISTS ix_ev_res ON events(resident_id, at DESC)",
      "CREATE INDEX IF NOT EXISTS ix_ev_time ON events(at DESC)",
      "CREATE INDEX IF NOT EXISTS ix_ev_kind ON events(plate, kind, at DESC)",
      "CREATE TABLE IF NOT EXISTS osce_sessions ( id TEXT PRIMARY KEY, resident_id INTEGER NOT NULL REFERENCES residents(id) ON DELETE CASCADE, trainer TEXT NOT NULL, station_id TEXT, station_no TEXT, cand TEXT NOT NULL, phase TEXT NOT NULL DEFAULT 'door', note TEXT, started_at INTEGER, ends_at INTEGER, created_at INTEGER NOT NULL, closed_at INTEGER, score REAL, max REAL )",
      "CREATE INDEX IF NOT EXISTS ix_os_res ON osce_sessions(resident_id, created_at DESC)",
      "CREATE INDEX IF NOT EXISTS ix_os_ph ON osce_sessions(phase, created_at DESC)",
      "CREATE TABLE IF NOT EXISTS osce_feed ( id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES osce_sessions(id) ON DELETE CASCADE, item_id TEXT NOT NULL, kind TEXT NOT NULL, label TEXT, body TEXT, when_txt TEXT, at INTEGER NOT NULL, UNIQUE (session_id, item_id) )",
      "CREATE TABLE IF NOT EXISTS osce_tasks ( session_id TEXT NOT NULL REFERENCES osce_sessions(id) ON DELETE CASCADE, idx INTEGER NOT NULL, done INTEGER NOT NULL DEFAULT 0, text TEXT, at INTEGER, PRIMARY KEY (session_id, idx) )",
      "CREATE TABLE IF NOT EXISTS osce_marks ( session_id TEXT NOT NULL REFERENCES osce_sessions(id) ON DELETE CASCADE, item_key TEXT NOT NULL, label TEXT, score REAL NOT NULL DEFAULT 0, max REAL NOT NULL DEFAULT 0, note TEXT, PRIMARY KEY (session_id, item_key) )",
      "CREATE TABLE IF NOT EXISTS papers ( id TEXT PRIMARY KEY, title TEXT NOT NULL, trainer TEXT NOT NULL, minutes INTEGER, opens_at INTEGER, closes_at INTEGER, created_at INTEGER NOT NULL )",
      "CREATE TABLE IF NOT EXISTS paper_items ( paper_id TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE, idx INTEGER NOT NULL, stem TEXT NOT NULL, options TEXT NOT NULL, key_idx INTEGER NOT NULL, rationale TEXT, domain TEXT, sub TEXT, topic TEXT, PRIMARY KEY (paper_id, idx) )",
      "CREATE TABLE IF NOT EXISTS paper_assign ( paper_id TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE, resident_id INTEGER NOT NULL REFERENCES residents(id) ON DELETE CASCADE, status TEXT NOT NULL DEFAULT 'set', started_at INTEGER, submitted_at INTEGER, score REAL, max REAL, PRIMARY KEY (paper_id, resident_id) )",
      "CREATE INDEX IF NOT EXISTS ix_pa_res ON paper_assign(resident_id, status)",
      "CREATE TABLE IF NOT EXISTS paper_answers ( paper_id TEXT NOT NULL, resident_id INTEGER NOT NULL, idx INTEGER NOT NULL, choice INTEGER, correct INTEGER, ms INTEGER, PRIMARY KEY (paper_id, resident_id, idx), FOREIGN KEY (paper_id, resident_id) REFERENCES paper_assign(paper_id, resident_id) ON DELETE CASCADE )"
  ],
  [
      "CREATE TABLE IF NOT EXISTS trainers ( email TEXT PRIMARY KEY, name TEXT, role TEXT NOT NULL DEFAULT 'trainer', active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, created_by TEXT, last_seen INTEGER )",
      "CREATE TABLE IF NOT EXISTS access_codes ( id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT NOT NULL UNIQUE, trainer TEXT NOT NULL, label TEXT, cohort TEXT, year TEXT, max_uses INTEGER, expires_at INTEGER, active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, changed_at INTEGER, changed_by TEXT )",
      "CREATE INDEX IF NOT EXISTS ix_ac_trainer ON access_codes(trainer, active)",
      "ALTER TABLE residents ADD COLUMN email TEXT",
      "ALTER TABLE residents ADD COLUMN trainer TEXT",
      "ALTER TABLE residents ADD COLUMN access_code_id INTEGER",
      "ALTER TABLE residents ADD COLUMN institution TEXT",
      "ALTER TABLE residents ADD COLUMN mobile TEXT",
      "ALTER TABLE residents ADD COLUMN enrolled_at INTEGER",
      "UPDATE residents SET trainer = created_by WHERE trainer IS NULL",
      "CREATE UNIQUE INDEX IF NOT EXISTS ux_res_email ON residents(email) WHERE email IS NOT NULL",
      "CREATE INDEX IF NOT EXISTS ix_res_trainer ON residents(trainer, active)",
      "CREATE TABLE IF NOT EXISTS resident_summary ( resident_id INTEGER PRIMARY KEY REFERENCES residents(id) ON DELETE CASCADE, data TEXT NOT NULL, overall REAL, status TEXT, updated_at INTEGER NOT NULL )",
      "CREATE TABLE IF NOT EXISTS audit ( id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT NOT NULL, role TEXT, action TEXT NOT NULL, target TEXT, detail TEXT, at INTEGER NOT NULL )",
      "CREATE INDEX IF NOT EXISTS ix_audit_at ON audit(at DESC)"
  ],
  [
      "ALTER TABLE trainers ADD COLUMN pw_hash TEXT",
      "ALTER TABLE trainers ADD COLUMN pw_salt TEXT",
      "ALTER TABLE trainers ADD COLUMN pw_set_at INTEGER",
      "ALTER TABLE trainers ADD COLUMN must_change INTEGER NOT NULL DEFAULT 0",
      "CREATE TABLE IF NOT EXISTS sessions ( token_hash TEXT PRIMARY KEY, email TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, last_used INTEGER, ua TEXT )",
      "CREATE INDEX IF NOT EXISTS ix_sess_email ON sessions(email)",
      "CREATE TABLE IF NOT EXISTS login_fail ( id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT, ip TEXT, at INTEGER NOT NULL )",
      "CREATE INDEX IF NOT EXISTS ix_lf_email ON login_fail(email, at)",
      "CREATE INDEX IF NOT EXISTS ix_lf_ip ON login_fail(ip, at)"
  ],
  [
      "ALTER TABLE trainers ADD COLUMN pw_lookup TEXT",
      "CREATE UNIQUE INDEX IF NOT EXISTS ux_tr_lookup ON trainers(pw_lookup) WHERE pw_lookup IS NOT NULL"
  ]
];
