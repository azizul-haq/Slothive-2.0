-- Migration 19: Multi-Version Submissions & Rubrics Extensions (Sprint 4)
-- Adds aggregate marks and feedback columns to presentation_submissions.

BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE presentation_submissions ADD (
    marks         NUMBER(5, 2),
    feedback      CLOB,
    marks_status  VARCHAR2(20) DEFAULT ''draft''
  )';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -1430 THEN RAISE; END IF; -- Ignore if columns already exist
END;
/

COMMIT;
