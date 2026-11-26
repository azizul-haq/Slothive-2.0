-- =====================================================================
-- SlotHive 2.0 - TASK S1 Foundation Migration
-- Migration 17: Foundation Migration & Rooms Catalog Hardening
-- =====================================================================

-- 1. DUPLICATE CHECK (Task S1.1.a)
-- Query for slots that currently have more than one non-cancelled booking.
-- Print the offenders and STOP with an application error if any exist.
DECLARE
  v_count NUMBER := 0;
  v_msg   VARCHAR2(4000) := '';
BEGIN
  SELECT COUNT(*) INTO v_count
    FROM (
      SELECT slot_id, COUNT(*) AS cnt
        FROM bookings
       WHERE status <> 'cancelled'
       GROUP BY slot_id
      HAVING COUNT(*) > 1
    );

  IF v_count > 0 THEN
    FOR r IN (
      SELECT slot_id, COUNT(*) AS cnt
        FROM bookings
       WHERE status <> 'cancelled'
       GROUP BY slot_id
      HAVING COUNT(*) > 1
    ) LOOP
      v_msg := v_msg || 'Slot ID ' || r.slot_id || ' has ' || r.cnt || ' active bookings. ';
    END LOOP;
    RAISE_APPLICATION_ERROR(-20001, 'MIGRATION ABORTED: Duplicate active bookings detected: ' || v_msg);
  END IF;
END;
/

-- 2. ACTIVE BOOKING UNIQUE FUNCTION-BASED INDEX (Task S1.1.b, Decision #2)
-- Drop plain unique constraint/index uq_bookings_slot if present
BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE bookings DROP CONSTRAINT uq_bookings_slot';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -2443 THEN NULL; END IF;
END;
/

BEGIN
  EXECUTE IMMEDIATE 'DROP INDEX uq_bookings_slot';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -1418 THEN NULL; END IF;
END;
/

-- Drop uq_active_slot_booking if it was named that previously
BEGIN
  EXECUTE IMMEDIATE 'DROP INDEX uq_active_slot_booking';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -1418 THEN NULL; END IF;
END;
/

-- Create uq_active_booking_slot
BEGIN
  EXECUTE IMMEDIATE 'CREATE UNIQUE INDEX uq_active_booking_slot ON bookings (CASE WHEN status <> ''cancelled'' THEN slot_id END)';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 THEN RAISE; END IF;
END;
/

-- 3. ROOMS_CATALOG TABLE & RELATIONSHIP (Task S1.1.c, Decision #7)
-- ROOMS_CATALOG(room_id PK, room_number UNIQUE, building, floor,
--   capacity, department_id nullable, room_type, equipment VARCHAR2(255),
--   is_active, is_maintenance DEFAULT 0, created_at)

-- Create table if missing
BEGIN
  EXECUTE IMMEDIATE 'CREATE TABLE rooms_catalog (
    room_id         NUMBER(10) PRIMARY KEY,
    catalog_id      NUMBER(10),
    room_number     VARCHAR2(50) NOT NULL,
    room_name       VARCHAR2(50),
    building        VARCHAR2(100) DEFAULT ''Academic Building'' NOT NULL,
    floor           VARCHAR2(20) DEFAULT ''1st Floor'' NOT NULL,
    capacity        NUMBER(4) DEFAULT 40 NOT NULL,
    department_id   NUMBER(10),
    room_type       VARCHAR2(50) DEFAULT ''Presentation Room'' NOT NULL,
    equipment       VARCHAR2(255),
    is_active       NUMBER(1) DEFAULT 1 NOT NULL,
    is_maintenance  NUMBER(1) DEFAULT 0 NOT NULL,
    created_at      TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
    CONSTRAINT uq_rooms_cat_num UNIQUE (room_number)
  )';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 THEN RAISE; END IF;
END;
/

-- Add any missing columns if rooms_catalog was created earlier
BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE rooms_catalog ADD (
    room_id        NUMBER(10),
    room_number    VARCHAR2(50),
    department_id  NUMBER(10) REFERENCES departments(department_id),
    room_type      VARCHAR2(50) DEFAULT ''Presentation Room'',
    equipment      VARCHAR2(255),
    is_maintenance NUMBER(1) DEFAULT 0
  )';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -1430 THEN NULL; END IF;
END;
/

-- Sequence for rooms_catalog
BEGIN
  EXECUTE IMMEDIATE 'CREATE SEQUENCE seq_rooms_catalog START WITH 1 INCREMENT BY 1 NOCACHE';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 THEN NULL; END IF;
END;
/

-- Sync room_id with catalog_id, and room_number with room_name
UPDATE rooms_catalog
   SET room_id = catalog_id
 WHERE room_id IS NULL AND catalog_id IS NOT NULL;

UPDATE rooms_catalog
   SET catalog_id = room_id
 WHERE catalog_id IS NULL AND room_id IS NOT NULL;

UPDATE rooms_catalog
   SET room_number = room_name
 WHERE room_number IS NULL AND room_name IS NOT NULL;

UPDATE rooms_catalog
   SET room_name = room_number
 WHERE room_name IS NULL AND room_number IS NOT NULL;

UPDATE rooms_catalog
   SET room_type = 'Presentation Room'
 WHERE room_type IS NULL;

UPDATE rooms_catalog
   SET is_maintenance = 0
 WHERE is_maintenance IS NULL;

COMMIT;

-- Ensure room_number has unique constraint
BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE rooms_catalog ADD CONSTRAINT uq_rooms_cat_num UNIQUE (room_number)';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE NOT IN (-2264, -2261) THEN NULL; END IF;
END;
/

-- Trigger to sync room_id and catalog_id, room_number and room_name
CREATE OR REPLACE TRIGGER trg_rooms_catalog_bi
BEFORE INSERT ON rooms_catalog FOR EACH ROW
BEGIN
  IF :NEW.room_id IS NULL AND :NEW.catalog_id IS NULL THEN
    :NEW.room_id := seq_rooms_catalog.NEXTVAL;
    :NEW.catalog_id := :NEW.room_id;
  ELSIF :NEW.room_id IS NULL THEN
    :NEW.room_id := :NEW.catalog_id;
  ELSIF :NEW.catalog_id IS NULL THEN
    :NEW.catalog_id := :NEW.room_id;
  END IF;

  IF :NEW.room_number IS NULL AND :NEW.room_name IS NOT NULL THEN
    :NEW.room_number := :NEW.room_name;
  ELSIF :NEW.room_name IS NULL AND :NEW.room_number IS NOT NULL THEN
    :NEW.room_name := :NEW.room_number;
  END IF;

  IF :NEW.room_type IS NULL THEN
    :NEW.room_type := 'Presentation Room';
  END IF;

  IF :NEW.is_maintenance IS NULL THEN
    :NEW.is_maintenance := 0;
  END IF;
END;
/

-- Backfill rooms_catalog from DISTINCT room numbers already used by sessions
INSERT INTO rooms_catalog (room_number, room_name, building, floor, capacity, room_type, is_active, is_maintenance)
SELECT DISTINCT r.room_number, r.room_number, 'Academic Building', '1st Floor', 40, 'Presentation Room', 1, 0
  FROM rooms r
 WHERE r.room_number IS NOT NULL
   AND NOT EXISTS (
     SELECT 1 FROM rooms_catalog rc
      WHERE LOWER(rc.room_number) = LOWER(r.room_number)
         OR LOWER(rc.room_name) = LOWER(r.room_number)
   );

COMMIT;

-- Sync room_id / catalog_id for newly inserted rows
UPDATE rooms_catalog
   SET room_id = catalog_id
 WHERE room_id IS NULL;

COMMIT;

-- Add catalog_room_id FK to rooms table
BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE rooms ADD (catalog_room_id NUMBER(10) REFERENCES rooms_catalog(catalog_id))';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -1430 THEN RAISE; END IF;
END;
/

-- Backfill catalog_room_id and catalog_id on rooms
UPDATE rooms r
   SET r.catalog_room_id = (
     SELECT rc.catalog_id 
       FROM rooms_catalog rc 
      WHERE LOWER(rc.room_number) = LOWER(r.room_number)
         OR LOWER(rc.room_name) = LOWER(r.room_number)
         OR rc.catalog_id = r.catalog_id
         OR rc.room_id = r.catalog_id
   )
 WHERE r.catalog_room_id IS NULL;

UPDATE rooms r
   SET r.catalog_id = r.catalog_room_id
 WHERE r.catalog_id IS NULL;

COMMIT;

-- Verify zero nulls before setting NOT NULL
DECLARE
  v_nulls NUMBER := 0;
BEGIN
  SELECT COUNT(*) INTO v_nulls FROM rooms WHERE catalog_room_id IS NULL;
  IF v_nulls > 0 THEN
    RAISE_APPLICATION_ERROR(-20002, 'Cannot make catalog_room_id NOT NULL: ' || v_nulls || ' NULL values remain in rooms table');
  ELSE
    EXECUTE IMMEDIATE 'ALTER TABLE rooms MODIFY (catalog_room_id NOT NULL)';
  END IF;
END;
/

-- 4. SYSTEM SETTINGS SEEDING (Task S1.1.d)
MERGE INTO system_settings s
USING (
  SELECT 'MAX_GROUP_SIZE' AS k, '5' AS v, 'int' AS t, 1 AS min_v, 20 AS max_v,
         'Maximum number of students permitted in a group presentation booking (including the group leader).' AS d FROM dual
  UNION ALL
  SELECT 'MIN_SLOT_MINUTES', '10', 'int', 5, 120,
         'Minimum allowed duration for an individual presentation slot (in minutes).' FROM dual
  UNION ALL
  SELECT 'CANCEL_DEADLINE_HOURS', '2', 'int', 0, 72,
         'Hours before presentation start time by which a student must cancel their booking.' FROM dual
  UNION ALL
  SELECT 'CHECKIN_WINDOW_MINUTES', '30', 'int', 5, 240,
         'Minutes around slot start time during which presentation check-in is allowed.' FROM dual
  UNION ALL
  SELECT 'MAX_UPLOAD_MB', '20', 'int', 1, 100,
         'Maximum allowed file size (in megabytes) for individual presentation file uploads.' FROM dual
  UNION ALL
  SELECT 'DEFAULT_DEADLINE_DAYS', '3', 'int', 1, 30,
         'Default submission deadline offset (in days) after the presentation session date.' FROM dual
  UNION ALL
  SELECT 'MAX_REVISIONS', '3', 'int', 1, 20,
         'Maximum number of submission revisions allowed per presentation booking.' FROM dual
  UNION ALL
  SELECT 'WAITLIST_OFFER_HOURS', '2', 'int', 1, 24,
         'Offer window (hours) for promoted waitlisted students before expiring and passing to the next student.' FROM dual
  UNION ALL
  SELECT 'MAX_APPOINTMENTS_PER_WEEK', '3', 'int', 1, 20,
         'Maximum number of active counselling appointments a student can request per week.' FROM dual
  UNION ALL
  SELECT 'COUNSELLING_DEFAULT_MINUTES', '30', 'int', 10, 120,
         'Default session duration (in minutes) for teacher counselling appointments.' FROM dual
  UNION ALL
  SELECT 'FOLLOWUP_OVERDUE_DAYS', '7', 'int', 1, 60,
         'Days after counselling session follow-up due date before it is flagged as overdue.' FROM dual
  UNION ALL
  SELECT 'LOGIN_MAX_ATTEMPTS', '15', 'int', 3, 100,
         'Maximum failed login attempts allowed within the rate-limiting window before temporary lockout.' FROM dual
  UNION ALL
  SELECT 'LOGIN_WINDOW_MINUTES', '15', 'int', 1, 120,
         'Duration of the rate-limiting monitoring window (in minutes) for failed login tracking.' FROM dual
  UNION ALL
  SELECT 'ALLOW_REBOOK_AFTER_CANCEL', '1', 'int', 0, 1,
         'Allow students to rebook a slot or course presentation after previously cancelling (1 = yes, 0 = no).' FROM dual
) src
ON (s.setting_key = src.k)
WHEN MATCHED THEN
  UPDATE SET s.value_type = src.t, s.min_value = src.min_v, s.max_value = src.max_v, s.description = src.d
WHEN NOT MATCHED THEN
  INSERT (setting_key, setting_value, value_type, min_value, max_value, description)
  VALUES (src.k, src.v, src.t, src.min_v, src.max_v, src.d);

-- Enforce MAX_UPLOAD_MB = 20 as specified in Decision #1
UPDATE system_settings SET setting_value = '20' WHERE setting_key = 'MAX_UPLOAD_MB';

COMMIT;

-- 5. WIDEN STATUS CHECK CONSTRAINTS (Task S1.1.e)
-- Bookings status check: include confirmed, completed, cancelled, no_show, provisional, attended, expired
DECLARE
  v_cond VARCHAR2(4000);
BEGIN
  FOR c IN (
    SELECT constraint_name, search_condition 
      FROM user_constraints 
     WHERE table_name = 'BOOKINGS' 
       AND constraint_type = 'C'
  ) LOOP
    v_cond := c.search_condition;
    IF v_cond LIKE '%status IN%' OR v_cond LIKE '%STATUS IN%' THEN
      EXECUTE IMMEDIATE 'ALTER TABLE bookings DROP CONSTRAINT ' || c.constraint_name;
    END IF;
  END LOOP;
END;
/

BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE bookings ADD CONSTRAINT chk_booking_status CHECK (status IN (''confirmed'', ''completed'', ''cancelled'', ''expired'', ''attended'', ''no_show'', ''provisional''))';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -2264 THEN RAISE; END IF;
END;
/

-- Counseling sessions status check: requested, confirmed, scheduled, declined, in_progress, completed, cancelled, no_show
DECLARE
  v_cond VARCHAR2(4000);
BEGIN
  FOR c IN (
    SELECT constraint_name, search_condition 
      FROM user_constraints 
     WHERE table_name = 'COUNSELING_SESSIONS' 
       AND constraint_type = 'C'
  ) LOOP
    v_cond := c.search_condition;
    IF v_cond LIKE '%status IN%' OR v_cond LIKE '%STATUS IN%' THEN
      EXECUTE IMMEDIATE 'ALTER TABLE counseling_sessions DROP CONSTRAINT ' || c.constraint_name;
    END IF;
  END LOOP;
END;
/

BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE counseling_sessions ADD CONSTRAINT chk_cs_status CHECK (status IN (''requested'', ''confirmed'', ''scheduled'', ''declined'', ''in_progress'', ''completed'', ''cancelled'', ''no_show''))';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -2264 THEN RAISE; END IF;
END;
/

COMMIT;
