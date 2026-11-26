-- SlotHive 2.0 - Student ID Card Verification Queue Migration
-- Adds verification_status, verification_note, verified_by, verified_at to STUDENTS
-- Ensures is_verified exists on USERS and is kept in sync.

-- 1. Add is_verified to USERS if not already present
DECLARE
  v_col_exists NUMBER := 0;
BEGIN
  SELECT COUNT(*) INTO v_col_exists
    FROM user_tab_cols
   WHERE table_name = 'USERS' AND column_name = 'IS_VERIFIED';
  IF v_col_exists = 0 THEN
    EXECUTE IMMEDIATE 'ALTER TABLE users ADD (is_verified NUMBER(1) DEFAULT 0 NOT NULL)';
    EXECUTE IMMEDIATE 'UPDATE users SET is_verified = 1 WHERE role IN (''teacher'', ''admin'')';
    COMMIT;
  END IF;
END;
/

-- 2. Add verification columns to STUDENTS if not already present
DECLARE
  v_col_exists NUMBER := 0;
BEGIN
  SELECT COUNT(*) INTO v_col_exists
    FROM user_tab_cols
   WHERE table_name = 'STUDENTS' AND column_name = 'VERIFICATION_STATUS';
  IF v_col_exists = 0 THEN
    EXECUTE IMMEDIATE 'ALTER TABLE students ADD (
      verification_status VARCHAR2(10) DEFAULT ''pending'' NOT NULL,
      verification_note   VARCHAR2(255),
      verified_by         NUMBER(10),
      verified_at         TIMESTAMP,
      CONSTRAINT chk_students_verif_status CHECK (verification_status IN (''pending'',''approved'',''rejected'')),
      CONSTRAINT fk_students_verified_by FOREIGN KEY (verified_by) REFERENCES users(user_id)
    )';
    COMMIT;
  END IF;
END;
/
