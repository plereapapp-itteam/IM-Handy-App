-- Brings the original Guild database up to the current build.
--
--   wrangler d1 execute im-data-base --remote --file=./migrate_im_data_base.sql
--
-- Run ONCE. It adds student numbers, trial accounts, the enrolment fields
-- and the feedback table. It creates nothing that already exists and
-- deletes nothing at all.
--
-- If it stops with "no such table: residents", this is not the Guild's
-- database and nothing was changed — tell me and stop there.
-- If it stops with "duplicate column name: student_no", it has already
-- been applied and nothing was changed.
--
-- D1 rolls the whole file back on any error, so a failure leaves the
-- database exactly as it was.

-- -------------------------------------------------- enrolment fields
ALTER TABLE residents ADD COLUMN student_no  INTEGER;
ALTER TABLE residents ADD COLUMN email       TEXT;
ALTER TABLE residents ADD COLUMN institution TEXT;
ALTER TABLE residents ADD COLUMN expires_at  INTEGER;
ALTER TABLE residents ADD COLUMN remarks     TEXT;
ALTER TABLE residents ADD COLUMN trial_hours INTEGER;

-- ------------------------------------------------ the number sequence
CREATE TABLE IF NOT EXISTS counters (
  name  TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);

-- Number the residents already enrolled, in the order they were enrolled.
-- created_at is that order; id breaks ties and covers any row with a
-- missing or shared timestamp, so the result is deterministic.
UPDATE residents
   SET student_no = (
       SELECT COUNT(*)
         FROM residents r2
        WHERE COALESCE(r2.created_at, 0) <  COALESCE(residents.created_at, 0)
           OR (COALESCE(r2.created_at, 0) = COALESCE(residents.created_at, 0)
               AND r2.id <= residents.id)
   )
 WHERE student_no IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS residents_student_no ON residents (student_no);

-- Continue above the highest number just issued, never below it.
INSERT INTO counters (name, value)
VALUES ('student_no', (SELECT COALESCE(MAX(student_no), 0) FROM residents))
ON CONFLICT(name) DO UPDATE
   SET value = MAX(counters.value, (SELECT COALESCE(MAX(student_no), 0) FROM residents));

-- ------------------------------------------------------- feedback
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
