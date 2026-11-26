-- Migration 21: Attendance Table & Check-in Settings
-- Creates ATTENDANCE table with status present|late|absent|excused
-- Seeds CHECKIN_LATE_MINUTES in SYSTEM_SETTINGS

DECLARE
  v_exists NUMBER;
BEGIN
  -- 1. Create ATTENDANCE table
  SELECT COUNT(*) INTO v_exists FROM user_tables WHERE table_name = 'ATTENDANCE';
  IF v_exists = 0 THEN
    EXECUTE IMMEDIATE 'CREATE TABLE attendance (
      attendance_id NUMBER PRIMARY KEY,
      booking_id    NUMBER(10) NOT NULL UNIQUE CONSTRAINT fk_attendance_booking REFERENCES bookings(booking_id) ON DELETE CASCADE,
      status        VARCHAR2(20) NOT NULL CONSTRAINT chk_attendance_status CHECK (status IN (''present'', ''late'', ''absent'', ''excused'')),
      marked_by     NUMBER(10) NOT NULL CONSTRAINT fk_attendance_marked_by REFERENCES users(user_id),
      marked_at     TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL
    )';
    DBMS_OUTPUT.PUT_LINE('Created ATTENDANCE table.');
  ELSE
    DBMS_OUTPUT.PUT_LINE('ATTENDANCE table already exists.');
  END IF;

  -- 2. Create Sequence
  SELECT COUNT(*) INTO v_exists FROM user_sequences WHERE sequence_name = 'ATTENDANCE_SEQ';
  IF v_exists = 0 THEN
    EXECUTE IMMEDIATE 'CREATE SEQUENCE attendance_seq START WITH 1 INCREMENT BY 1 NOCACHE';
    DBMS_OUTPUT.PUT_LINE('Created ATTENDANCE_SEQ.');
  ELSE
    DBMS_OUTPUT.PUT_LINE('ATTENDANCE_SEQ already exists.');
  END IF;
END;
/

-- 3. Create Trigger for auto-increment PK
CREATE OR REPLACE TRIGGER trg_attendance_pk
BEFORE INSERT ON attendance
FOR EACH ROW
WHEN (new.attendance_id IS NULL)
BEGIN
  SELECT attendance_seq.NEXTVAL INTO :new.attendance_id FROM dual;
END;
/

-- 4. Seed CHECKIN_LATE_MINUTES in SYSTEM_SETTINGS
DECLARE
  v_cnt NUMBER;
BEGIN
  SELECT COUNT(*) INTO v_cnt FROM system_settings WHERE setting_key = 'CHECKIN_LATE_MINUTES';
  IF v_cnt = 0 THEN
    INSERT INTO system_settings (setting_key, setting_value, value_type, min_value, max_value, description)
    VALUES (
      'CHECKIN_LATE_MINUTES',
      '5',
      'int',
      1,
      60,
      'Minutes after slot start time after which a presentation check-in is marked late.'
    );
    COMMIT;
    DBMS_OUTPUT.PUT_LINE('Seeded CHECKIN_LATE_MINUTES in system_settings.');
  ELSE
    DBMS_OUTPUT.PUT_LINE('CHECKIN_LATE_MINUTES already exists in system_settings.');
  END IF;
END;
/
