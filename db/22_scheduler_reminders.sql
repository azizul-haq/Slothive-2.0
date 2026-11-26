-- Migration 22: Scheduler, Reminders & Notification Extensions (Task S4)
-- Adds link_url and widens type on notifications table.
-- Creates REMINDER_LOG table to enforce unique (entity_type, entity_id, kind) reminders.

-- 1. Extend NOTIFICATIONS table with link_url and wider type
BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE notifications ADD (link_url VARCHAR2(255))';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -1430 THEN RAISE; END IF; -- Ignore if column already exists
END;
/

BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE notifications MODIFY (type VARCHAR2(50))';
EXCEPTION
  WHEN OTHERS THEN
    NULL;
END;
/

-- 2. Create REMINDER_LOG table
BEGIN
  EXECUTE IMMEDIATE 'CREATE TABLE reminder_log (
    reminder_id   NUMBER(10) PRIMARY KEY,
    entity_type   VARCHAR2(30) NOT NULL,
    entity_id     NUMBER(10) NOT NULL,
    kind          VARCHAR2(50) NOT NULL,
    sent_at       TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
    CONSTRAINT uq_reminder_log UNIQUE (entity_type, entity_id, kind)
  )';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 THEN RAISE; END IF; -- Table already exists
END;
/

-- 3. Sequence for REMINDER_LOG
BEGIN
  EXECUTE IMMEDIATE 'CREATE SEQUENCE seq_reminder_log START WITH 1 INCREMENT BY 1 NOCACHE';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE != -955 THEN RAISE; END IF;
END;
/

-- 4. Trigger for REMINDER_LOG auto-increment
CREATE OR REPLACE TRIGGER trg_reminder_log_bi
BEFORE INSERT ON reminder_log
FOR EACH ROW
WHEN (NEW.reminder_id IS NULL)
BEGIN
  :NEW.reminder_id := seq_reminder_log.NEXTVAL;
END;
/
