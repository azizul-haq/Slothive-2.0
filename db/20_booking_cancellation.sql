-- Migration 20: Add cancellation tracking columns to BOOKINGS
-- Adds cancellation_reason, cancelled_by, and cancelled_at to bookings table

DECLARE
  v_exists NUMBER;
BEGIN
  SELECT COUNT(*) INTO v_exists
    FROM user_tab_cols
   WHERE table_name = 'BOOKINGS' AND column_name = 'CANCELLATION_REASON';

  IF v_exists = 0 THEN
    EXECUTE IMMEDIATE 'ALTER TABLE bookings ADD (
      cancellation_reason  VARCHAR2(500),
      cancelled_by         NUMBER(10),
      cancelled_at         TIMESTAMP
    )';
    DBMS_OUTPUT.PUT_LINE('Added cancellation_reason, cancelled_by, cancelled_at to BOOKINGS.');
  ELSE
    DBMS_OUTPUT.PUT_LINE('Cancellation columns already exist on BOOKINGS.');
  END IF;
END;
/
