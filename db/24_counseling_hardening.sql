-- Migration 24: Counselling Availability and Appointments Hardening (Sprint 6)
-- Adds direct teacher_id, active slot unique index, subject, reason, requested_at,
-- standardizes categories to 7 fixed values, and supports appointments/counselling views.

-- 1. Add teacher_id to counseling_sessions if missing
BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE counseling_sessions ADD (teacher_id NUMBER(10))';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -1430 THEN RAISE; END IF;
END;
/

-- Backfill teacher_id from counseling_threads
UPDATE counseling_sessions cs
   SET teacher_id = (SELECT th.teacher_id FROM counseling_threads th WHERE th.thread_id = cs.thread_id)
 WHERE teacher_id IS NULL;
COMMIT;

-- Ensure teacher_id is NOT NULL and has FK
BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE counseling_sessions MODIFY (teacher_id NOT NULL)';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -1442 THEN RAISE; END IF; -- already NOT NULL
END;
/

BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE counseling_sessions ADD CONSTRAINT fk_cs_teacher FOREIGN KEY (teacher_id) REFERENCES teachers(teacher_id)';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -2275 THEN RAISE; END IF; -- already exists
END;
/

-- 2. Add subject, reason, requested_at, appointment_date, start_time, category columns
BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE counseling_sessions ADD (
    subject           VARCHAR2(250),
    reason            VARCHAR2(1000),
    requested_at      TIMESTAMP DEFAULT SYSTIMESTAMP,
    appointment_date  DATE,
    start_time        VARCHAR2(5),
    category          VARCHAR2(50)
  )';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -1430 THEN RAISE; END IF;
END;
/

-- Backfill new columns from existing columns
UPDATE counseling_sessions
   SET subject = NVL(subject, title),
       reason = NVL(reason, note),
       requested_at = NVL(requested_at, created_at),
       appointment_date = NVL(appointment_date, session_date),
       start_time = NVL(start_time, session_time),
       category = NVL(category, topic_category)
 WHERE subject IS NULL OR requested_at IS NULL OR appointment_date IS NULL;
COMMIT;

-- 3. Standardize historical categories to the 7 fixed values:
-- 'Academic', 'Career guidance', 'Project', 'Assignment', 'Personal', 'General', 'Disciplinary'
UPDATE counseling_sessions SET topic_category = 'Academic', category = 'Academic' WHERE topic_category = 'Academic Guidance';
UPDATE counseling_sessions SET topic_category = 'Career guidance', category = 'Career guidance' WHERE topic_category = 'Career';
COMMIT;

-- Drop old category check constraint if any and re-add 7 fixed categories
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
    IF v_cond LIKE '%topic_category IN%' OR v_cond LIKE '%chk_cs_category%' THEN
      EXECUTE IMMEDIATE 'ALTER TABLE counseling_sessions DROP CONSTRAINT ' || c.constraint_name;
    END IF;
  END LOOP;
END;
/

BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE counseling_sessions ADD CONSTRAINT chk_cs_category CHECK (topic_category IN (''Academic'', ''Career guidance'', ''Project'', ''Assignment'', ''Personal'', ''General'', ''Disciplinary''))';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -2264 THEN RAISE; END IF;
END;
/

-- 4. Unique Active Slot Reservation Index on (teacher_id, session_date, session_time)
-- excluding 'cancelled' and 'declined'
BEGIN
  EXECUTE IMMEDIATE 'DROP INDEX uq_active_counsel_slot';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -1418 THEN RAISE; END IF; -- index does not exist
END;
/

CREATE UNIQUE INDEX uq_active_counsel_slot ON counseling_sessions (
  CASE WHEN status NOT IN ('cancelled', 'declined') THEN teacher_id END,
  CASE WHEN status NOT IN ('cancelled', 'declined') THEN session_date END,
  CASE WHEN status NOT IN ('cancelled', 'declined') THEN session_time END
);

CREATE OR REPLACE TRIGGER trg_sessions_bi
BEFORE INSERT ON counseling_sessions FOR EACH ROW
BEGIN
  IF :NEW.session_id IS NULL THEN
    :NEW.session_id := seq_sessions.NEXTVAL;
  END IF;
  IF :NEW.teacher_id IS NULL AND :NEW.thread_id IS NOT NULL THEN
    BEGIN
      SELECT teacher_id INTO :NEW.teacher_id FROM counseling_threads WHERE thread_id = :NEW.thread_id;
    EXCEPTION
      WHEN NO_DATA_FOUND THEN NULL;
    END;
  END IF;
  IF LOWER(:NEW.topic_category) = 'academic' OR LOWER(:NEW.topic_category) = 'academic guidance' THEN
    :NEW.topic_category := 'Academic';
  ELSIF LOWER(:NEW.topic_category) = 'career' OR LOWER(:NEW.topic_category) = 'career guidance' THEN
    :NEW.topic_category := 'Career guidance';
  ELSIF LOWER(:NEW.topic_category) = 'project' THEN
    :NEW.topic_category := 'Project';
  ELSIF LOWER(:NEW.topic_category) = 'assignment' THEN
    :NEW.topic_category := 'Assignment';
  ELSIF LOWER(:NEW.topic_category) = 'personal' THEN
    :NEW.topic_category := 'Personal';
  ELSIF LOWER(:NEW.topic_category) = 'general' THEN
    :NEW.topic_category := 'General';
  ELSIF LOWER(:NEW.topic_category) = 'disciplinary' THEN
    :NEW.topic_category := 'Disciplinary';
  END IF;
  IF :NEW.appointment_date IS NULL THEN
    :NEW.appointment_date := :NEW.session_date;
  END IF;
  IF :NEW.start_time IS NULL THEN
    :NEW.start_time := :NEW.session_time;
  END IF;
  IF :NEW.subject IS NULL THEN
    :NEW.subject := :NEW.title;
  END IF;
  IF :NEW.reason IS NULL THEN
    :NEW.reason := :NEW.note;
  END IF;
  IF :NEW.category IS NULL THEN
    :NEW.category := :NEW.topic_category;
  END IF;
  IF :NEW.requested_at IS NULL THEN
    :NEW.requested_at := SYSTIMESTAMP;
  END IF;
END;
/

-- 5. Extend counseling_availability with column aliases: weekday, slot_minutes, break_minutes, max_daily
BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE counseling_availability ADD (
    weekday        VARCHAR2(15),
    slot_minutes   NUMBER(3),
    break_minutes  NUMBER(3),
    max_daily      NUMBER(2)
  )';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -1430 THEN RAISE; END IF;
END;
/

UPDATE counseling_availability
   SET weekday = NVL(weekday, day_of_week),
       slot_minutes = NVL(slot_minutes, slot_duration_min),
       max_daily = NVL(max_daily, max_daily_sessions);
COMMIT;

-- 6. Create compatibility views (if privileges permit)
BEGIN
  EXECUTE IMMEDIATE 'CREATE OR REPLACE VIEW counselling_availability AS SELECT * FROM counseling_availability';
  EXECUTE IMMEDIATE 'CREATE OR REPLACE VIEW counselling_unavailable_dates AS SELECT * FROM counseling_unavailable_dates';
  EXECUTE IMMEDIATE 'CREATE OR REPLACE VIEW appointments AS SELECT * FROM counseling_sessions';
EXCEPTION
  WHEN OTHERS THEN
    NULL; -- Skip if view creation privileges not granted
END;
/

COMMIT;
