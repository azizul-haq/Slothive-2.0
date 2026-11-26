-- Migration 18: Counselling System Overhaul (Sprint 3)
-- Adds structured notes, decline reasons, breaks & unavailable dates, and session feedback linkage.

-- 1. Add decline_reason, cancellation_reason, and private_note to counseling_sessions
BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE counseling_sessions ADD (
    decline_reason       VARCHAR2(500),
    cancellation_reason  VARCHAR2(500),
    private_note         CLOB
  )';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -1430 THEN RAISE; END IF; -- Ignore if columns already exist
END;
/

-- 2. Add break_start and break_end to counseling_availability
BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE counseling_availability ADD (
    break_start  VARCHAR2(5),
    break_end    VARCHAR2(5)
  )';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -1430 THEN RAISE; END IF;
END;
/

-- 3. Create counseling_unavailable_dates table
BEGIN
  EXECUTE IMMEDIATE 'CREATE TABLE counseling_unavailable_dates (
    unavailable_id    NUMBER(10) PRIMARY KEY,
    teacher_id        NUMBER(10) NOT NULL REFERENCES teachers(teacher_id) ON DELETE CASCADE,
    unavailable_date  DATE NOT NULL,
    reason            VARCHAR2(255),
    created_at        TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
    CONSTRAINT uq_counsel_unavail UNIQUE (teacher_id, unavailable_date)
  )';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 THEN RAISE; END IF; -- Table already exists
END;
/

BEGIN
  EXECUTE IMMEDIATE 'CREATE SEQUENCE seq_counsel_unavail START WITH 1 INCREMENT BY 1 NOCACHE';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 THEN RAISE; END IF;
END;
/

CREATE OR REPLACE TRIGGER trg_counsel_unavail_bi
BEFORE INSERT ON counseling_unavailable_dates FOR EACH ROW
WHEN (NEW.unavailable_id IS NULL)
BEGIN
  :NEW.unavailable_id := seq_counsel_unavail.NEXTVAL;
END;
/

-- 4. Add session_id to feedback table and link to counseling_sessions
BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE feedback ADD (
    session_id NUMBER(10) REFERENCES counseling_sessions(session_id) ON DELETE CASCADE
  )';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -1430 THEN RAISE; END IF;
END;
/

COMMIT;
