-- SlotHive 2.0 - Room Maintenance and Blackout Dates Migration
-- Adds is_maintenance and maintenance_note to ROOMS
-- Creates BLACKOUT_DATES table and sequence

-- 1. Add maintenance columns to ROOMS
DECLARE
  v_col_exists NUMBER := 0;
BEGIN
  SELECT COUNT(*) INTO v_col_exists
    FROM user_tab_cols
   WHERE table_name = 'ROOMS' AND column_name = 'IS_MAINTENANCE';
  IF v_col_exists = 0 THEN
    EXECUTE IMMEDIATE 'ALTER TABLE rooms ADD (
      is_maintenance   NUMBER(1)     DEFAULT 0 NOT NULL,
      maintenance_note VARCHAR2(255)
    )';
    COMMIT;
  END IF;
END;
/

-- 2. Create BLACKOUT_DATES sequence
DECLARE
  v_seq_exists NUMBER := 0;
BEGIN
  SELECT COUNT(*) INTO v_seq_exists
    FROM user_sequences
   WHERE sequence_name = 'SEQ_BLACKOUT_DATES';
  IF v_seq_exists = 0 THEN
    EXECUTE IMMEDIATE 'CREATE SEQUENCE seq_blackout_dates START WITH 1 INCREMENT BY 1 NOCACHE';
  END IF;
END;
/

-- 3. Create BLACKOUT_DATES table
DECLARE
  v_tbl_exists NUMBER := 0;
BEGIN
  SELECT COUNT(*) INTO v_tbl_exists
    FROM user_tables
   WHERE table_name = 'BLACKOUT_DATES';
  IF v_tbl_exists = 0 THEN
    EXECUTE IMMEDIATE 'CREATE TABLE blackout_dates (
      blackout_id NUMBER(10) PRIMARY KEY,
      start_date  DATE NOT NULL,
      end_date    DATE NOT NULL,
      reason      VARCHAR2(255) NOT NULL,
      room_id     NUMBER(10) NULL,
      created_by  NUMBER(10) NOT NULL REFERENCES users(user_id),
      created_at  TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
      CONSTRAINT chk_blackout_dates CHECK (end_date >= start_date),
      CONSTRAINT fk_blackout_room FOREIGN KEY (room_id) REFERENCES rooms(room_id)
    )';
    COMMIT;
  END IF;
END;
/
