-- =====================================================================
-- SlotHive 2.0 - Sprint 1 Schema Migration
-- Migration 16: Foundation & Target Feature Schema Hardening
-- =====================================================================

-- 1. FIX ACTIVE BOOKING UNIQUENESS (Decision #2)
-- Drop unconditional constraint and replace with conditional function-based index
BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE bookings DROP CONSTRAINT uq_bookings_slot';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -2443 THEN RAISE; END IF;
END;
/

BEGIN
  EXECUTE IMMEDIATE 'CREATE UNIQUE INDEX uq_active_slot_booking ON bookings (CASE WHEN status <> ''cancelled'' THEN slot_id END)';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 THEN RAISE; END IF;
END;
/

-- Expand bookings status check constraint to include attended and no_show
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
    IF v_cond LIKE '%status IN%' THEN
      EXECUTE IMMEDIATE 'ALTER TABLE bookings DROP CONSTRAINT ' || c.constraint_name;
    END IF;
  END LOOP;
END;
/

BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE bookings ADD CONSTRAINT chk_booking_status CHECK (status IN (''confirmed'', ''completed'', ''cancelled'', ''expired'', ''attended'', ''no_show''))';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -2264 THEN RAISE; END IF; -- ORA-02264: name already used by an existing constraint
END;
/

-- 2. PHYSICAL ROOM CATALOG (Decision #7)
BEGIN
  EXECUTE IMMEDIATE 'CREATE TABLE rooms_catalog (
    catalog_id   NUMBER(10) PRIMARY KEY,
    room_name    VARCHAR2(50) NOT NULL UNIQUE,
    building     VARCHAR2(100) DEFAULT ''Academic Building'' NOT NULL,
    floor        VARCHAR2(20) DEFAULT ''1st Floor'' NOT NULL,
    capacity     NUMBER(4) DEFAULT 40 NOT NULL,
    is_active    NUMBER(1) DEFAULT 1 NOT NULL,
    created_at   TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL
  )';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 THEN RAISE; END IF;
END;
/

BEGIN
  EXECUTE IMMEDIATE 'CREATE SEQUENCE seq_rooms_catalog START WITH 1 INCREMENT BY 1 NOCACHE';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 THEN RAISE; END IF;
END;
/

CREATE OR REPLACE TRIGGER trg_rooms_catalog_bi
BEFORE INSERT ON rooms_catalog FOR EACH ROW
WHEN (NEW.catalog_id IS NULL)
BEGIN
  :NEW.catalog_id := seq_rooms_catalog.NEXTVAL;
END;
/

-- Populate rooms_catalog from existing distinct room numbers
INSERT INTO rooms_catalog (room_name, building, floor, capacity, is_active)
SELECT DISTINCT room_number, 'Academic Building', '1st Floor', 40, 1
  FROM rooms
 WHERE room_number IS NOT NULL
   AND room_number NOT IN (SELECT room_name FROM rooms_catalog);

-- Link rooms table to rooms_catalog
BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE rooms ADD (catalog_id NUMBER(10) REFERENCES rooms_catalog(catalog_id))';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -1430 THEN RAISE; END IF; -- ORA-01430: column being added already exists in table
END;
/

UPDATE rooms r
   SET r.catalog_id = (SELECT rc.catalog_id FROM rooms_catalog rc WHERE rc.room_name = r.room_number)
 WHERE r.catalog_id IS NULL;

COMMIT;

-- 3. COUNSELLING AVAILABILITY & LIFECYCLE (Decision #3)
BEGIN
  EXECUTE IMMEDIATE 'CREATE TABLE counseling_availability (
    availability_id     NUMBER(10) PRIMARY KEY,
    teacher_id          NUMBER(10) NOT NULL REFERENCES teachers(teacher_id),
    day_of_week         VARCHAR2(15) NOT NULL,
    start_time          VARCHAR2(5) NOT NULL,
    end_time            VARCHAR2(5) NOT NULL,
    slot_duration_min   NUMBER(3) DEFAULT 30 NOT NULL,
    max_daily_sessions  NUMBER(2) DEFAULT 8 NOT NULL,
    is_active           NUMBER(1) DEFAULT 1 NOT NULL,
    created_at          TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
    CONSTRAINT chk_avail_day CHECK (day_of_week IN (''Sunday'',''Monday'',''Tuesday'',''Wednesday'',''Thursday'',''Friday'',''Saturday''))
  )';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 THEN RAISE; END IF;
END;
/

BEGIN
  EXECUTE IMMEDIATE 'CREATE SEQUENCE seq_counseling_avail START WITH 1 INCREMENT BY 1 NOCACHE';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 THEN RAISE; END IF;
END;
/

CREATE OR REPLACE TRIGGER trg_counseling_avail_bi
BEFORE INSERT ON counseling_availability FOR EACH ROW
WHEN (NEW.availability_id IS NULL)
BEGIN
  :NEW.availability_id := seq_counseling_avail.NEXTVAL;
END;
/

-- Expand counseling_sessions table
ALTER TABLE counseling_sessions MODIFY (
  status VARCHAR2(20)
);

BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE counseling_sessions ADD (
    source              VARCHAR2(20) DEFAULT ''teacher_scheduled'' NOT NULL,
    follow_up_due_date  DATE,
    is_private          NUMBER(1) DEFAULT 0 NOT NULL
  )';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -1430 THEN RAISE; END IF;
END;
/

BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE counseling_sessions ADD CONSTRAINT chk_cs_source CHECK (source IN (''student_request'', ''teacher_scheduled''))';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -2264 THEN RAISE; END IF;
END;
/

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
    IF v_cond LIKE '%status IN%' THEN
      EXECUTE IMMEDIATE 'ALTER TABLE counseling_sessions DROP CONSTRAINT ' || c.constraint_name;
    END IF;
  END LOOP;
END;
/

-- Preserves existing 'scheduled' rows while adding all target lifecycle states
BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE counseling_sessions ADD CONSTRAINT chk_cs_status CHECK (status IN (''requested'', ''confirmed'', ''scheduled'', ''declined'', ''in_progress'', ''completed'', ''cancelled'', ''no_show''))';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -2264 THEN RAISE; END IF;
END;
/

-- 4. WAITLIST EXTENSIONS (Decision #5)
BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE waitlist ADD (
    status            VARCHAR2(20) DEFAULT ''waiting'' NOT NULL,
    offered_slot_id   NUMBER(10) REFERENCES slots(slot_id),
    offered_at        TIMESTAMP,
    offer_expires_at  TIMESTAMP
  )';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -1430 THEN RAISE; END IF;
END;
/

BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE waitlist ADD CONSTRAINT chk_waitlist_status CHECK (status IN (''waiting'', ''offered'', ''accepted'', ''expired'', ''cancelled''))';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -2264 THEN RAISE; END IF;
END;
/

-- 5. MULTI-VERSION SUBMISSIONS (Decision #4)
BEGIN
  EXECUTE IMMEDIATE 'CREATE TABLE submission_versions (
    version_id       NUMBER(10) PRIMARY KEY,
    booking_id       NUMBER(10) NOT NULL REFERENCES bookings(booking_id),
    version_number   NUMBER(3) NOT NULL,
    submitted_by     NUMBER(10) NOT NULL REFERENCES users(user_id),
    video_link       VARCHAR2(500),
    notes            CLOB,
    is_draft         NUMBER(1) DEFAULT 0 NOT NULL,
    is_late          NUMBER(1) DEFAULT 0 NOT NULL,
    submitted_at     TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
    CONSTRAINT uq_sub_version UNIQUE (booking_id, version_number)
  )';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 THEN RAISE; END IF;
END;
/

BEGIN
  EXECUTE IMMEDIATE 'CREATE SEQUENCE seq_sub_versions START WITH 1 INCREMENT BY 1 NOCACHE';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 THEN RAISE; END IF;
END;
/

CREATE OR REPLACE TRIGGER trg_sub_versions_bi
BEFORE INSERT ON submission_versions FOR EACH ROW
WHEN (NEW.version_id IS NULL)
BEGIN
  :NEW.version_id := seq_sub_versions.NEXTVAL;
END;
/

BEGIN
  EXECUTE IMMEDIATE 'CREATE TABLE submission_version_files (
    file_id           NUMBER(10) PRIMARY KEY,
    version_id        NUMBER(10) NOT NULL REFERENCES submission_versions(version_id) ON DELETE CASCADE,
    original_filename VARCHAR2(255) NOT NULL,
    stored_filename   VARCHAR2(255) NOT NULL,
    file_path         VARCHAR2(500) NOT NULL,
    file_size_bytes   NUMBER(12) NOT NULL,
    mime_type         VARCHAR2(100) NOT NULL,
    created_at        TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL
  )';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 THEN RAISE; END IF;
END;
/

BEGIN
  EXECUTE IMMEDIATE 'CREATE SEQUENCE seq_sub_version_files START WITH 1 INCREMENT BY 1 NOCACHE';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 THEN RAISE; END IF;
END;
/

CREATE OR REPLACE TRIGGER trg_sub_ver_files_bi
BEFORE INSERT ON submission_version_files FOR EACH ROW
WHEN (NEW.file_id IS NULL)
BEGIN
  :NEW.file_id := seq_sub_version_files.NEXTVAL;
END;
/

-- 6. RUBRICS AND CRITERION MARKS (Feature F6)
BEGIN
  EXECUTE IMMEDIATE 'CREATE TABLE rubrics (
    rubric_id    NUMBER(10) PRIMARY KEY,
    course_id    NUMBER(10) NOT NULL REFERENCES courses(course_id),
    title        VARCHAR2(150) NOT NULL,
    total_marks  NUMBER(5, 2) DEFAULT 100 NOT NULL,
    is_active    NUMBER(1) DEFAULT 1 NOT NULL,
    created_by   NUMBER(10) NOT NULL REFERENCES users(user_id),
    created_at   TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL
  )';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 THEN RAISE; END IF;
END;
/

BEGIN
  EXECUTE IMMEDIATE 'CREATE SEQUENCE seq_rubrics START WITH 1 INCREMENT BY 1 NOCACHE';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 THEN RAISE; END IF;
END;
/

CREATE OR REPLACE TRIGGER trg_rubrics_bi
BEFORE INSERT ON rubrics FOR EACH ROW
WHEN (NEW.rubric_id IS NULL)
BEGIN
  :NEW.rubric_id := seq_rubrics.NEXTVAL;
END;
/

BEGIN
  EXECUTE IMMEDIATE 'CREATE TABLE rubric_criteria (
    criterion_id NUMBER(10) PRIMARY KEY,
    rubric_id    NUMBER(10) NOT NULL REFERENCES rubrics(rubric_id) ON DELETE CASCADE,
    title        VARCHAR2(150) NOT NULL,
    description  VARCHAR2(500),
    max_score    NUMBER(5, 2) NOT NULL,
    display_order NUMBER(3) DEFAULT 1 NOT NULL
  )';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 THEN RAISE; END IF;
END;
/

BEGIN
  EXECUTE IMMEDIATE 'CREATE SEQUENCE seq_rubric_criteria START WITH 1 INCREMENT BY 1 NOCACHE';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 THEN RAISE; END IF;
END;
/

CREATE OR REPLACE TRIGGER trg_rubric_crit_bi
BEFORE INSERT ON rubric_criteria FOR EACH ROW
WHEN (NEW.criterion_id IS NULL)
BEGIN
  :NEW.criterion_id := seq_rubric_criteria.NEXTVAL;
END;
/

BEGIN
  EXECUTE IMMEDIATE 'CREATE TABLE submission_marks (
    mark_id          NUMBER(10) PRIMARY KEY,
    booking_id       NUMBER(10) NOT NULL REFERENCES bookings(booking_id),
    criterion_id     NUMBER(10) NOT NULL REFERENCES rubric_criteria(criterion_id),
    score            NUMBER(5, 2) NOT NULL,
    graded_by        NUMBER(10) NOT NULL REFERENCES users(user_id),
    status           VARCHAR2(20) DEFAULT ''draft'' NOT NULL,
    feedback         CLOB,
    graded_at        TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
    CONSTRAINT uq_booking_criterion UNIQUE (booking_id, criterion_id),
    CONSTRAINT chk_mark_status CHECK (status IN (''draft'', ''published''))
  )';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 THEN RAISE; END IF;
END;
/

BEGIN
  EXECUTE IMMEDIATE 'CREATE SEQUENCE seq_submission_marks START WITH 1 INCREMENT BY 1 NOCACHE';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 THEN RAISE; END IF;
END;
/

CREATE OR REPLACE TRIGGER trg_sub_marks_bi
BEFORE INSERT ON submission_marks FOR EACH ROW
WHEN (NEW.mark_id IS NULL)
BEGIN
  :NEW.mark_id := seq_submission_marks.NEXTVAL;
END;
/

-- 7. SYSTEM SETTINGS SEED (Decision #1 & Decision #5)
UPDATE system_settings 
   SET setting_value = '20' 
 WHERE setting_key = 'MAX_UPLOAD_MB';

MERGE INTO system_settings s
USING (
  SELECT 'WAITLIST_OFFER_HOURS' AS k, '2' AS v, 'int' AS t, 1 AS min_v, 24 AS max_v,
         'Waitlist offer window (hours) before passing to next student' AS d
    FROM dual
) src
ON (s.setting_key = src.k)
WHEN NOT MATCHED THEN
  INSERT (setting_key, setting_value, value_type, min_value, max_value, description)
  VALUES (src.k, src.v, src.t, src.min_v, src.max_v, src.d);

COMMIT;
