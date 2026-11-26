-- Migration 25: Counselling Notes and Follow-ups with Strict Privacy (Task S7)
-- Creates SESSION_NOTES, FOLLOW_UPS, and extends FEEDBACK with 4 rating criteria.

-- 1. Create SESSION_NOTES table
BEGIN
  EXECUTE IMMEDIATE 'CREATE TABLE session_notes (
    note_id              NUMBER(10) PRIMARY KEY,
    session_id           NUMBER(10) NOT NULL REFERENCES counseling_sessions(session_id) ON DELETE CASCADE,
    problem              CLOB,
    summary              CLOB,
    observation          CLOB,
    advice               CLOB,
    recommended_actions  CLOB,
    additional           CLOB,
    visibility           VARCHAR2(10) DEFAULT ''private'' NOT NULL CHECK (visibility IN (''private'', ''shared'')),
    author_id            NUMBER(10) NOT NULL REFERENCES teachers(teacher_id),
    created_at           TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
    updated_at           TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL
  )';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 THEN RAISE; END IF;
END;
/

BEGIN
  EXECUTE IMMEDIATE 'CREATE SEQUENCE seq_session_notes START WITH 1 INCREMENT BY 1 NOCACHE';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 THEN RAISE; END IF;
END;
/

CREATE OR REPLACE TRIGGER trg_session_notes_bi
BEFORE INSERT ON session_notes FOR EACH ROW
BEGIN
  IF :NEW.note_id IS NULL THEN
    :NEW.note_id := seq_session_notes.NEXTVAL;
  END IF;
  IF :NEW.created_at IS NULL THEN
    :NEW.created_at := SYSTIMESTAMP;
  END IF;
  :NEW.updated_at := SYSTIMESTAMP;
END;
/

-- Index for session_notes lookup by session_id and visibility
BEGIN
  EXECUTE IMMEDIATE 'CREATE INDEX idx_sn_session_vis ON session_notes(session_id, visibility)';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 AND SQLCODE != -1408 THEN RAISE; END IF;
END;
/

-- 2. Create FOLLOW_UPS table
BEGIN
  EXECUTE IMMEDIATE 'CREATE TABLE follow_ups (
    followup_id   NUMBER(10) PRIMARY KEY,
    session_id    NUMBER(10) REFERENCES counseling_sessions(session_id) ON DELETE CASCADE,
    student_id    NUMBER(10) NOT NULL REFERENCES students(student_id),
    teacher_id    NUMBER(10) NOT NULL REFERENCES teachers(teacher_id),
    subject       VARCHAR2(255) NOT NULL,
    description   CLOB,
    due_date      DATE NOT NULL,
    priority      VARCHAR2(20) DEFAULT ''medium'' NOT NULL CHECK (priority IN (''low'', ''medium'', ''high'', ''urgent'')),
    status        VARCHAR2(20) DEFAULT ''pending'' NOT NULL CHECK (status IN (''pending'', ''completed'', ''cancelled'')),
    resolved_at   TIMESTAMP,
    created_at    TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
    updated_at    TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL
  )';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 THEN RAISE; END IF;
END;
/

BEGIN
  EXECUTE IMMEDIATE 'CREATE SEQUENCE seq_follow_ups START WITH 1 INCREMENT BY 1 NOCACHE';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 THEN RAISE; END IF;
END;
/

CREATE OR REPLACE TRIGGER trg_follow_ups_bi
BEFORE INSERT ON follow_ups FOR EACH ROW
BEGIN
  IF :NEW.followup_id IS NULL THEN
    :NEW.followup_id := seq_follow_ups.NEXTVAL;
  END IF;
  IF :NEW.created_at IS NULL THEN
    :NEW.created_at := SYSTIMESTAMP;
  END IF;
  :NEW.updated_at := SYSTIMESTAMP;
END;
/

-- Index for teacher and student follow-up queries
BEGIN
  EXECUTE IMMEDIATE 'CREATE INDEX idx_fu_teacher_status ON follow_ups(teacher_id, status, due_date)';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 AND SQLCODE != -1408 THEN RAISE; END IF;
END;
/

BEGIN
  EXECUTE IMMEDIATE 'CREATE INDEX idx_fu_student_status ON follow_ups(student_id, status, due_date)';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 AND SQLCODE != -1408 THEN RAISE; END IF;
END;
/

-- 3. Extend FEEDBACK table with 4 rating criteria
BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE feedback ADD (
    rating_helpfulness  NUMBER(1) CHECK (rating_helpfulness BETWEEN 1 AND 5),
    rating_clarity      NUMBER(1) CHECK (rating_clarity BETWEEN 1 AND 5),
    rating_punctuality  NUMBER(1) CHECK (rating_punctuality BETWEEN 1 AND 5),
    rating_overall      NUMBER(1) CHECK (rating_overall BETWEEN 1 AND 5)
  )';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -1430 THEN RAISE; END IF;
END;
/

-- Backfill 4 ratings from existing rating column
UPDATE feedback
   SET rating_helpfulness = rating,
       rating_clarity     = rating,
       rating_punctuality = rating,
       rating_overall     = rating
 WHERE rating_overall IS NULL AND rating IS NOT NULL;

-- 4. Backfill SESSION_NOTES from existing counseling_sessions notes
INSERT INTO session_notes (session_id, summary, visibility, author_id, created_at)
SELECT cs.session_id,
       cs.note,
       'shared',
       th.teacher_id,
       cs.created_at
  FROM counseling_sessions cs
  JOIN counseling_threads th ON th.thread_id = cs.thread_id
 WHERE cs.note IS NOT NULL
   AND NOT EXISTS (
     SELECT 1 FROM session_notes sn WHERE sn.session_id = cs.session_id AND sn.visibility = 'shared'
   );

INSERT INTO session_notes (session_id, summary, visibility, author_id, created_at)
SELECT cs.session_id,
       cs.private_note,
       'private',
       th.teacher_id,
       cs.created_at
  FROM counseling_sessions cs
  JOIN counseling_threads th ON th.thread_id = cs.thread_id
 WHERE cs.private_note IS NOT NULL
   AND NOT EXISTS (
     SELECT 1 FROM session_notes sn WHERE sn.session_id = cs.session_id AND sn.visibility = 'private'
   );

-- 5. Backfill FOLLOW_UPS from existing counseling_sessions follow-up flags
INSERT INTO follow_ups (session_id, student_id, teacher_id, subject, due_date, priority, status, created_at)
SELECT cs.session_id,
       th.student_id,
       th.teacher_id,
       COALESCE(cs.subject, cs.title, 'Counselling Follow-up'),
       COALESCE(cs.follow_up_due_date, cs.session_date + 7, TRUNC(SYSDATE) + 7),
       'medium',
       CASE WHEN cs.status = 'completed' THEN 'completed' ELSE 'pending' END,
       cs.created_at
  FROM counseling_sessions cs
  JOIN counseling_threads th ON th.thread_id = cs.thread_id
 WHERE cs.follow_up_needed = 1
   AND NOT EXISTS (
     SELECT 1 FROM follow_ups fu WHERE fu.session_id = cs.session_id
   );

COMMIT;
