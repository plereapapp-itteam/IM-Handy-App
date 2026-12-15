-- Part two: the number sequence and the feedback table.
--
--   wrangler d1 execute im-data-base --remote --file=./migrate_part2.sql
--
-- The columns were added separately. This creates the counter, numbers the
-- residents already enrolled, locks the number down with a unique index,
-- and adds the feedback table.
--
-- It deletes nothing and changes no existing name, code, cohort or
-- timestamp. Run it once, on a roster where nobody is numbered yet.

CREATE TABLE IF NOT EXISTS counters (
  name  TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);

-- Number the residents already enrolled, in the order they were enrolled.
--
-- The rank counts rows by created_at (the enrolment order), with id
-- breaking ties and covering any row whose timestamp is missing or
-- shared. It deliberately does NOT look at student_no: a subquery that
-- tested "student_no IS NULL" would see that set shrink as the UPDATE
-- ran, and hand the same number to two people.
--
-- This assumes no resident is numbered yet, which is the case here. If
-- any already were, the unique index below rejects the result and D1
-- rolls the whole file back, so a wrong run changes nothing rather than
-- corrupting the roster.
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

-- Continue above the highest number issued, never below it.
INSERT INTO counters (name, value)
VALUES ('student_no', (SELECT COALESCE(MAX(student_no), 0) FROM residents))
ON CONFLICT(name) DO UPDATE
   SET value = MAX(counters.value, (SELECT COALESCE(MAX(student_no), 0) FROM residents));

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
