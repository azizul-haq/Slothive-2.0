-- Migration 26: Immutable Submission Versions, Header Statuses, and Default Rubrics (Task S8)

-- 1. Extend presentation_submissions with status, revision instructions, and structured feedback
BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE presentation_submissions ADD (
    status                VARCHAR2(30) DEFAULT ''submitted'',
    revision_instructions CLOB,
    feedback_strengths    CLOB,
    feedback_weaknesses   CLOB,
    feedback_improvements CLOB,
    feedback_corrections  CLOB,
    feedback_comments     CLOB
  )';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -1430 THEN RAISE; END IF;
END;
/

BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE presentation_submissions ADD CONSTRAINT chk_sub_header_status CHECK (
    status IN (''not_submitted'', ''submitted'', ''under_review'', ''revision_required'', ''resubmitted'', ''reviewed'', ''completed'')
  )';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -2264 AND SQLCODE != -2261 THEN RAISE; END IF;
END;
/

-- Backfill status for existing presentation_submissions
UPDATE presentation_submissions
   SET status = CASE
     WHEN is_draft = 1 THEN 'not_submitted'
     WHEN marks_status = 'published' THEN 'reviewed'
     WHEN submitted_at IS NOT NULL THEN 'submitted'
     ELSE 'not_submitted'
   END
 WHERE status IS NULL OR status = 'submitted';
COMMIT;

-- 2. Extend submission_versions with submission_id and version_no
BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE submission_versions ADD (
    submission_id NUMBER(10) REFERENCES presentation_submissions(submission_id) ON DELETE CASCADE,
    version_no    NUMBER(3)
  )';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -1430 THEN RAISE; END IF;
END;
/

-- Backfill submission_id and version_no on existing submission_versions
UPDATE submission_versions sv
   SET sv.submission_id = (SELECT ps.submission_id FROM presentation_submissions ps WHERE ps.booking_id = sv.booking_id),
       sv.version_no = sv.version_number
 WHERE sv.submission_id IS NULL OR sv.version_no IS NULL;
COMMIT;

-- 3. Migrate existing submissions without versions into version 1 without losing files
DECLARE
  v_ver_id NUMBER(10);
BEGIN
  FOR r IN (
    SELECT ps.submission_id, ps.booking_id, ps.submitted_by, ps.video_link, ps.notes,
           ps.is_draft, ps.submitted_at, ps.created_at, rm.submission_deadline
      FROM presentation_submissions ps
      JOIN bookings b ON b.booking_id = ps.booking_id
      JOIN slots s ON s.slot_id = b.slot_id
      JOIN rooms rm ON rm.room_id = s.room_id
     WHERE NOT EXISTS (SELECT 1 FROM submission_versions sv WHERE sv.booking_id = ps.booking_id)
  ) LOOP
    v_ver_id := seq_sub_versions.NEXTVAL;

    INSERT INTO submission_versions (
      version_id, booking_id, submission_id, version_number, version_no,
      submitted_by, video_link, notes, is_draft, is_late, submitted_at
    ) VALUES (
      v_ver_id,
      r.booking_id,
      r.submission_id,
      1,
      1,
      r.submitted_by,
      r.video_link,
      r.notes,
      r.is_draft,
      CASE WHEN r.submitted_at > r.submission_deadline THEN 1 ELSE 0 END,
      COALESCE(r.submitted_at, r.created_at)
    );

    FOR f IN (
      SELECT original_name, stored_name, file_size, mime_type, uploaded_at
        FROM submission_files
       WHERE submission_id = r.submission_id
    ) LOOP
      INSERT INTO submission_version_files (
        file_id, version_id, original_filename, stored_filename, file_path, file_size_bytes, mime_type, created_at
      ) VALUES (
        seq_sub_version_files.NEXTVAL,
        v_ver_id,
        f.original_name,
        f.stored_name,
        f.stored_name,
        f.file_size,
        f.mime_type,
        f.uploaded_at
      );
    END LOOP;
  END LOOP;
  COMMIT;
END;
/

-- 4. Create RUBRIC_EVALUATIONS and RUBRIC_SCORES tables
BEGIN
  EXECUTE IMMEDIATE 'CREATE TABLE rubric_evaluations (
    evaluation_id    NUMBER(10) PRIMARY KEY,
    booking_id       NUMBER(10) NOT NULL REFERENCES bookings(booking_id) ON DELETE CASCADE,
    submission_id    NUMBER(10) REFERENCES presentation_submissions(submission_id) ON DELETE CASCADE,
    rubric_id        NUMBER(10) REFERENCES rubrics(rubric_id),
    student_id       NUMBER(10) REFERENCES students(student_id),
    total_score      NUMBER(5, 2),
    status           VARCHAR2(20) DEFAULT ''draft'' NOT NULL CHECK (status IN (''draft'', ''published'')),
    graded_by        NUMBER(10) NOT NULL REFERENCES users(user_id),
    graded_at        TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
    overall_feedback CLOB,
    created_at       TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
    updated_at       TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL
  )';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 THEN RAISE; END IF;
END;
/

BEGIN
  EXECUTE IMMEDIATE 'CREATE SEQUENCE seq_rubric_evaluations START WITH 1 INCREMENT BY 1 NOCACHE';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 THEN RAISE; END IF;
END;
/

CREATE OR REPLACE TRIGGER trg_rubric_eval_bi
BEFORE INSERT ON rubric_evaluations FOR EACH ROW
WHEN (NEW.evaluation_id IS NULL)
BEGIN
  :NEW.evaluation_id := seq_rubric_evaluations.NEXTVAL;
END;
/

BEGIN
  EXECUTE IMMEDIATE 'CREATE TABLE rubric_scores (
    score_id         NUMBER(10) PRIMARY KEY,
    evaluation_id    NUMBER(10) NOT NULL REFERENCES rubric_evaluations(evaluation_id) ON DELETE CASCADE,
    criterion_id     NUMBER(10) NOT NULL REFERENCES rubric_criteria(criterion_id),
    score            NUMBER(5, 2) NOT NULL,
    feedback         CLOB
  )';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 THEN RAISE; END IF;
END;
/

BEGIN
  EXECUTE IMMEDIATE 'CREATE SEQUENCE seq_rubric_scores START WITH 1 INCREMENT BY 1 NOCACHE';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 THEN RAISE; END IF;
END;
/

CREATE OR REPLACE TRIGGER trg_rubric_scores_bi
BEFORE INSERT ON rubric_scores FOR EACH ROW
WHEN (NEW.score_id IS NULL)
BEGIN
  :NEW.score_id := seq_rubric_scores.NEXTVAL;
END;
/

-- 5. Seed Default Course Rubrics (Content 30, Technical 25, Delivery 20, Slide Design 15, Q&A 10)
DECLARE
  v_teacher_id NUMBER(10);
  v_rubric_id  NUMBER(10);
BEGIN
  -- Find an active teacher user for authorship
  BEGIN
    SELECT teacher_id INTO v_teacher_id FROM teachers WHERE ROWNUM = 1;
  EXCEPTION
    WHEN NO_DATA_FOUND THEN
      SELECT user_id INTO v_teacher_id FROM users WHERE role = 'admin' AND ROWNUM = 1;
  END;

  FOR c IN (
    SELECT course_id FROM courses c
     WHERE NOT EXISTS (SELECT 1 FROM rubrics r WHERE r.course_id = c.course_id AND r.is_active = 1)
  ) LOOP
    v_rubric_id := seq_rubrics.NEXTVAL;

    INSERT INTO rubrics (
      rubric_id, course_id, title, total_marks, is_active, created_by, created_at
    ) VALUES (
      v_rubric_id, c.course_id, 'Standard Presentation Rubric', 100, 1, v_teacher_id, SYSTIMESTAMP
    );

    INSERT INTO rubric_criteria (criterion_id, rubric_id, title, description, max_score, display_order)
    VALUES (seq_rubric_criteria.NEXTVAL, v_rubric_id, 'Content', 'Depth of research, topic coverage, and relevance', 30, 1);

    INSERT INTO rubric_criteria (criterion_id, rubric_id, title, description, max_score, display_order)
    VALUES (seq_rubric_criteria.NEXTVAL, v_rubric_id, 'Technical', 'Accuracy of technical concepts, methodology, and implementation', 25, 2);

    INSERT INTO rubric_criteria (criterion_id, rubric_id, title, description, max_score, display_order)
    VALUES (seq_rubric_criteria.NEXTVAL, v_rubric_id, 'Delivery', 'Clarity of speech, pacing, engagement, and team coordination', 20, 3);

    INSERT INTO rubric_criteria (criterion_id, rubric_id, title, description, max_score, display_order)
    VALUES (seq_rubric_criteria.NEXTVAL, v_rubric_id, 'Slide Design', 'Visual appeal, structure, readability, and visual aids', 15, 4);

    INSERT INTO rubric_criteria (criterion_id, rubric_id, title, description, max_score, display_order)
    VALUES (seq_rubric_criteria.NEXTVAL, v_rubric_id, 'Q&A', 'Ability to defend decisions, respond accurately, and address inquiries', 10, 5);
  END LOOP;
  COMMIT;
END;
/

-- 6. Seed System Settings: ALLOW_LATE_SUBMISSIONS, GROUP_MARKS_POLICY
MERGE INTO system_settings dst
USING (
  SELECT 'ALLOW_LATE_SUBMISSIONS' AS setting_key, '0' AS setting_value, 'int' AS value_type, 0 AS min_value, 1 AS max_value, 'Allow presentation submissions after deadline marked as late (1 = allow, 0 = block)' AS description FROM dual
  UNION ALL
  SELECT 'GROUP_MARKS_POLICY' AS setting_key, 'shared' AS setting_value, 'string' AS value_type, NULL AS min_value, NULL AS max_value, 'Grading policy for group presentations: shared or per_member' AS description FROM dual
) src
ON (dst.setting_key = src.setting_key)
WHEN NOT MATCHED THEN
  INSERT (setting_key, setting_value, value_type, min_value, max_value, description, updated_at)
  VALUES (src.setting_key, src.setting_value, src.value_type, src.min_value, src.max_value, src.description, SYSTIMESTAMP);

COMMIT;
