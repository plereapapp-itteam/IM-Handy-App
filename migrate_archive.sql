-- Archiving, for the edit/delete/summary work.
--
--   Paste into the D1 console, or:
--   wrangler d1 execute im-data-base --remote --file=./migrate_archive.sql
--
-- One nullable column. Existing residents get NULL, which means "not
-- archived" — exactly how they behave today. Nothing else changes.
-- "duplicate column name: archived_at" means it has already been applied.

ALTER TABLE residents ADD COLUMN archived_at INTEGER;
