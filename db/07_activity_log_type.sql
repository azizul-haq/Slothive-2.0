-- Adds a short machine-friendly "activity type" column to activity_log so
-- the admin Activity page can show a proper category (e.g. "Room Created")
-- separately from the free-text description, plus the actor's role for
-- easy filtering. Run this after 01_tables.sql (and after 04_seed_data.sql
-- on an existing DB).

ALTER TABLE activity_log ADD (activity_type VARCHAR2(40));
