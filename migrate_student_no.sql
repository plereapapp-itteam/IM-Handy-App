-- Student numbers for a database that already has residents in it.
--
-- Run this ONCE against the live database:
--
--   wrangler d1 execute ple-reap --remote --file=./migrate_student_no.sql
--
-- A fresh database does not need it: schema.sql already carries these
-- columns. Running it twice is refused rather than silently repeated,
-- because ALTER TABLE ADD COLUMN has no IF NOT EXISTS in SQLite and will
-- stop on the first line with "duplicate column name: student_no". That
-- error means the migration has already run and nothing was changed.
--
-- Nothing here touches code, name, created_at, last_seen, or any row in
-- events, progress, papers, osce_* or paper_*. Access codes, academic
-- records and activity history come through untouched.

ALTER TABLE residents ADD COLUMN student_no  INTEGER;
ALTER TABLE residents ADD COLUMN email       TEXT;
ALTER TABLE residents ADD COLUMN institution TEXT;
ALTER TABLE residents ADD COLUMN expires_at  INTEGER;
ALTER TABLE residents ADD COLUMN remarks     TEXT;

CREATE TABLE IF NOT EXISTS counters (
  name  TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);

-- Number the residents already enrolled, in the order they were enrolled.
-- created_at is the enrollment order; id breaks ties and covers any row
-- whose created_at is missing or shared, so the result is deterministic
-- and the same on a re-run.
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

-- Start the sequence above the highest number just issued, so the next
-- enrolment continues rather than colliding.
INSERT INTO counters (name, value)
VALUES ('student_no', (SELECT COALESCE(MAX(student_no), 0) FROM residents))
ON CONFLICT(name) DO UPDATE
   SET value = MAX(counters.value, (SELECT COALESCE(MAX(student_no), 0) FROM residents));
