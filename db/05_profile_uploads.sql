-- Adds file-upload support for profile photos (all roles) and student ID cards.
-- Run this after 01_tables.sql (and after 04_seed_data.sql on an existing DB).

ALTER TABLE users ADD (avatar_path VARCHAR2(255));
ALTER TABLE students ADD (id_card_path VARCHAR2(255));
