-- 08_presentation_submissions.sql
-- Presentation Submissions schema for SlotHive 2.0

-- 1. Add submission deadline to rooms (if not already present)
ALTER TABLE rooms ADD (submission_deadline TIMESTAMP);

-- 2. Submissions table
CREATE TABLE presentation_submissions (
  submission_id     NUMBER(10)    NOT NULL,
  booking_id        NUMBER(10)    NOT NULL,
  submitted_by      NUMBER(10)    NOT NULL,
  video_link        VARCHAR2(500),
  notes             VARCHAR2(4000),
  is_draft          NUMBER(1)     DEFAULT 0 NOT NULL,
  submitted_at      TIMESTAMP,
  updated_at        TIMESTAMP,
  created_at        TIMESTAMP     DEFAULT SYSTIMESTAMP NOT NULL,
  CONSTRAINT pk_submissions PRIMARY KEY (submission_id),
  CONSTRAINT uq_submissions_booking UNIQUE (booking_id),
  CONSTRAINT fk_submissions_booking FOREIGN KEY (booking_id) REFERENCES bookings(booking_id) ON DELETE CASCADE,
  CONSTRAINT fk_submissions_user FOREIGN KEY (submitted_by) REFERENCES users(user_id)
);

CREATE SEQUENCE seq_submissions START WITH 1 INCREMENT BY 1;

CREATE OR REPLACE TRIGGER trg_submissions_bi
BEFORE INSERT ON presentation_submissions FOR EACH ROW
WHEN (NEW.submission_id IS NULL)
BEGIN
  :NEW.submission_id := seq_submissions.NEXTVAL;
END;
/

-- 3. Files attached to presentation submissions
CREATE TABLE submission_files (
  file_id           NUMBER(10)    NOT NULL,
  submission_id     NUMBER(10)    NOT NULL,
  original_name     VARCHAR2(255) NOT NULL,
  stored_name       VARCHAR2(255) NOT NULL,
  file_size         NUMBER(12)    NOT NULL,
  mime_type         VARCHAR2(100) NOT NULL,
  uploaded_at       TIMESTAMP     DEFAULT SYSTIMESTAMP NOT NULL,
  CONSTRAINT pk_submission_files PRIMARY KEY (file_id),
  CONSTRAINT fk_sub_files_sub FOREIGN KEY (submission_id) REFERENCES presentation_submissions(submission_id) ON DELETE CASCADE
);

CREATE SEQUENCE seq_submission_files START WITH 1 INCREMENT BY 1;

CREATE OR REPLACE TRIGGER trg_submission_files_bi
BEFORE INSERT ON submission_files FOR EACH ROW
WHEN (NEW.file_id IS NULL)
BEGIN
  :NEW.file_id := seq_submission_files.NEXTVAL;
END;
/

-- 4. Indexes for fast lookup
CREATE INDEX idx_sub_booking ON presentation_submissions(booking_id);
CREATE INDEX idx_sub_files_sub ON submission_files(submission_id);

-- 5. Backfill existing rooms: default deadline = session_date + 3 days at 23:59:59
UPDATE rooms
   SET submission_deadline = CAST(session_date + 3 AS TIMESTAMP)
 WHERE submission_deadline IS NULL;
COMMIT;
