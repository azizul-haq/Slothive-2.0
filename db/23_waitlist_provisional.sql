-- Migration 23: Waitlist Hardening & Provisional Bookings (Task S5)
-- 1. Ensure BOOKINGS table has offer_expires_at column and allows NULL token for provisional bookings.
-- 2. Drop plain unique constraint uq_waitlist_room_student on WAITLIST.
-- 3. Create unique function-based index uq_active_waitlist for active (waiting/offered) entries.
-- 4. Widen WAITLIST status check constraint to include 'left'.

-- Step 1: BOOKINGS column and token nullability
DECLARE
  v_exists NUMBER;
BEGIN
  SELECT COUNT(*) INTO v_exists
    FROM user_tab_cols
   WHERE table_name = 'BOOKINGS' AND column_name = 'OFFER_EXPIRES_AT';
  IF v_exists = 0 THEN
    EXECUTE IMMEDIATE 'ALTER TABLE bookings ADD (offer_expires_at TIMESTAMP)';
    DBMS_OUTPUT.PUT_LINE('Added offer_expires_at to BOOKINGS.');
  END IF;
END;
/

BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE bookings MODIFY (token NULL)';
EXCEPTION
  WHEN OTHERS THEN
    NULL;
END;
/

-- Step 2: Drop plain unique constraint uq_waitlist_room_student on WAITLIST
BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE waitlist DROP CONSTRAINT uq_waitlist_room_student';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -2443 THEN NULL; END IF;
END;
/

BEGIN
  EXECUTE IMMEDIATE 'DROP INDEX uq_waitlist_room_student';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -1418 THEN NULL; END IF;
END;
/

-- Step 3: Create unique function-based index for active waitlist entries
BEGIN
  EXECUTE IMMEDIATE 'DROP INDEX uq_active_waitlist';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -1418 THEN NULL; END IF;
END;
/

BEGIN
  EXECUTE IMMEDIATE 'CREATE UNIQUE INDEX uq_active_waitlist ON waitlist (
    CASE WHEN status IN (''waiting'', ''offered'') THEN room_id END,
    CASE WHEN status IN (''waiting'', ''offered'') THEN student_id END
  )';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 THEN RAISE; END IF;
END;
/

-- Step 4: Widen status check constraint on WAITLIST to include 'left'
DECLARE
  v_cond VARCHAR2(4000);
BEGIN
  FOR c IN (
    SELECT constraint_name, search_condition 
      FROM user_constraints 
     WHERE table_name = 'WAITLIST' 
       AND constraint_type = 'C'
  ) LOOP
    v_cond := c.search_condition;
    IF v_cond LIKE '%status IN%' OR v_cond LIKE '%STATUS IN%' THEN
      EXECUTE IMMEDIATE 'ALTER TABLE waitlist DROP CONSTRAINT ' || c.constraint_name;
    END IF;
  END LOOP;
END;
/

BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE waitlist ADD CONSTRAINT chk_waitlist_status CHECK (status IN (''waiting'', ''offered'', ''accepted'', ''expired'', ''cancelled'', ''left''))';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -2264 THEN RAISE; END IF;
END;
/
