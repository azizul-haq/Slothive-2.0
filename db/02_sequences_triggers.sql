-- =========================================================
-- Sequences + BEFORE INSERT triggers (Oracle 11g has no IDENTITY)
-- =========================================================

CREATE SEQUENCE seq_security_questions START WITH 1 INCREMENT BY 1;
CREATE OR REPLACE TRIGGER trg_security_questions_bi
BEFORE INSERT ON security_questions FOR EACH ROW
WHEN (NEW.question_id IS NULL)
BEGIN :NEW.question_id := seq_security_questions.NEXTVAL; END;
/

CREATE SEQUENCE seq_users START WITH 1 INCREMENT BY 1;
CREATE OR REPLACE TRIGGER trg_users_bi
BEFORE INSERT ON users FOR EACH ROW
WHEN (NEW.user_id IS NULL)
BEGIN :NEW.user_id := seq_users.NEXTVAL; END;
/
CREATE OR REPLACE TRIGGER trg_users_bu
BEFORE UPDATE ON users
FOR EACH ROW
BEGIN
  :NEW.updated_at := SYSTIMESTAMP;
END;
/

-- students/teachers reuse users.user_id as their own PK — no sequence needed for them.

CREATE SEQUENCE seq_courses START WITH 1 INCREMENT BY 1;
CREATE OR REPLACE TRIGGER trg_courses_bi
BEFORE INSERT ON courses FOR EACH ROW
WHEN (NEW.course_id IS NULL)
BEGIN :NEW.course_id := seq_courses.NEXTVAL; END;
/

CREATE SEQUENCE seq_rooms START WITH 1 INCREMENT BY 1;
CREATE OR REPLACE TRIGGER trg_rooms_bi
BEFORE INSERT ON rooms FOR EACH ROW
WHEN (NEW.room_id IS NULL)
BEGIN :NEW.room_id := seq_rooms.NEXTVAL; END;
/

CREATE SEQUENCE seq_slots START WITH 1 INCREMENT BY 1;
CREATE OR REPLACE TRIGGER trg_slots_bi
BEFORE INSERT ON slots FOR EACH ROW
WHEN (NEW.slot_id IS NULL)
BEGIN :NEW.slot_id := seq_slots.NEXTVAL; END;
/

CREATE SEQUENCE seq_bookings START WITH 1 INCREMENT BY 1;
CREATE OR REPLACE TRIGGER trg_bookings_bi
BEFORE INSERT ON bookings FOR EACH ROW
WHEN (NEW.booking_id IS NULL)
BEGIN :NEW.booking_id := seq_bookings.NEXTVAL; END;
/

CREATE SEQUENCE seq_waitlist START WITH 1 INCREMENT BY 1;
CREATE OR REPLACE TRIGGER trg_waitlist_bi
BEFORE INSERT ON waitlist FOR EACH ROW
WHEN (NEW.waitlist_id IS NULL)
BEGIN :NEW.waitlist_id := seq_waitlist.NEXTVAL; END;
/

CREATE SEQUENCE seq_threads START WITH 1 INCREMENT BY 1;
CREATE OR REPLACE TRIGGER trg_threads_bi
BEFORE INSERT ON counseling_threads FOR EACH ROW
WHEN (NEW.thread_id IS NULL)
BEGIN :NEW.thread_id := seq_threads.NEXTVAL; END;
/

CREATE SEQUENCE seq_sessions START WITH 1 INCREMENT BY 1;
CREATE OR REPLACE TRIGGER trg_sessions_bi
BEFORE INSERT ON counseling_sessions FOR EACH ROW
WHEN (NEW.session_id IS NULL)
BEGIN :NEW.session_id := seq_sessions.NEXTVAL; END;
/

CREATE SEQUENCE seq_feedback START WITH 1 INCREMENT BY 1;
CREATE OR REPLACE TRIGGER trg_feedback_bi
BEFORE INSERT ON feedback FOR EACH ROW
WHEN (NEW.feedback_id IS NULL)
BEGIN :NEW.feedback_id := seq_feedback.NEXTVAL; END;
/

CREATE SEQUENCE seq_notifications START WITH 1 INCREMENT BY 1;
CREATE OR REPLACE TRIGGER trg_notifications_bi
BEFORE INSERT ON notifications FOR EACH ROW
WHEN (NEW.notification_id IS NULL)
BEGIN :NEW.notification_id := seq_notifications.NEXTVAL; END;
/

CREATE SEQUENCE seq_activity_log START WITH 1 INCREMENT BY 1;
CREATE OR REPLACE TRIGGER trg_activity_log_bi
BEFORE INSERT ON activity_log FOR EACH ROW
WHEN (NEW.log_id IS NULL)
BEGIN :NEW.log_id := seq_activity_log.NEXTVAL; END;
/
