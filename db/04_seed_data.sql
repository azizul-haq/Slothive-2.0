-- =========================================================
-- Seed data: security questions + demo accounts matching the
-- approved prototype's demo users. Passwords below are the
-- PLAINTEXT to use when signing up through the app (the app
-- hashes them) — do NOT insert plaintext into password_hash in
-- a real run; use the app's signup flow or the hashing script
-- in scripts/seed-users.js instead. These INSERTs only cover
-- data that isn't password/answer-derived.
-- =========================================================

-- Security questions bank (exact six required)
INSERT INTO security_questions (question_id, question_text, is_active) VALUES (seq_security_questions.NEXTVAL, 'What is your date of birth?', 1);
INSERT INTO security_questions (question_id, question_text, is_active) VALUES (seq_security_questions.NEXTVAL, 'What is your favorite place?', 1);
INSERT INTO security_questions (question_id, question_text, is_active) VALUES (seq_security_questions.NEXTVAL, 'What is your favorite food?', 1);
INSERT INTO security_questions (question_id, question_text, is_active) VALUES (seq_security_questions.NEXTVAL, 'What is your student ID?', 1);
INSERT INTO security_questions (question_id, question_text, is_active) VALUES (seq_security_questions.NEXTVAL, 'What was the name of your first school?', 1);
INSERT INTO security_questions (question_id, question_text, is_active) VALUES (seq_security_questions.NEXTVAL, 'What is your favorite teacher''s name?', 1);
COMMIT;

-- Courses
INSERT INTO courses (course_id, course_code, course_name, department) VALUES (seq_courses.NEXTVAL, 'CSE327', 'Software Engineering', 'CSE');
INSERT INTO courses (course_id, course_code, course_name, department) VALUES (seq_courses.NEXTVAL, 'CSE411', 'Final Year Design Project I', 'CSE');
INSERT INTO courses (course_id, course_code, course_name, department) VALUES (seq_courses.NEXTVAL, 'CSE475', 'Machine Learning', 'CSE');
COMMIT;

-- Demo booking chain (rooms + slots + bookings) so the student panels
-- (browse/book, my bookings, feedback) have realistic data right after seeding.
-- NOTE: run `node scripts/seed-users.js` FIRST so the demo accounts exist
-- (teacher = Prof. Shobon Ahmed, students = Azizul Haque / Rahim Uddin).
-- Room A (2026-08-05): slot booked by Azizul Haque, plus an open slot.
INSERT INTO rooms (room_id, teacher_id, course_id, room_number, session_date, start_time, end_time, slot_duration_min)
SELECT seq_rooms.NEXTVAL, user_id, 1, 'R-101', DATE '2026-08-05', '10:00', '11:00', 60
  FROM users WHERE email = 'shobon.ahmed@slothive.edu';
INSERT INTO slots (slot_id, room_id, start_time, end_time, status) VALUES (seq_slots.NEXTVAL, seq_rooms.CURRVAL, '10:00', '11:00', 'booked');
INSERT INTO bookings (booking_id, slot_id, student_id, booking_type, topic, token, status)
VALUES (seq_bookings.NEXTVAL, seq_slots.CURRVAL,
        (SELECT user_id FROM users WHERE email = 'azizul.haque@slothive.edu'),
        'individual', 'Software Engineering consult', 'SEED0001', 'confirmed');
INSERT INTO slots (slot_id, room_id, start_time, end_time, status) VALUES (seq_slots.NEXTVAL, seq_rooms.CURRVAL, '11:00', '12:00', 'open');
COMMIT;

-- Room B (2026-08-06): slot booked by Rahim Uddin, plus an open slot.
INSERT INTO rooms (room_id, teacher_id, course_id, room_number, session_date, start_time, end_time, slot_duration_min)
SELECT seq_rooms.NEXTVAL, user_id, 1, 'R-101', DATE '2026-08-06', '10:00', '11:00', 60
  FROM users WHERE email = 'shobon.ahmed@slothive.edu';
INSERT INTO slots (slot_id, room_id, start_time, end_time, status) VALUES (seq_slots.NEXTVAL, seq_rooms.CURRVAL, '10:00', '11:00', 'booked');
INSERT INTO bookings (booking_id, slot_id, student_id, booking_type, topic, token, status)
VALUES (seq_bookings.NEXTVAL, seq_slots.CURRVAL,
        (SELECT user_id FROM users WHERE email = 'rahim.uddin@slothive.edu'),
        'individual', 'Software Engineering consult', 'SEED0002', 'confirmed');
INSERT INTO slots (slot_id, room_id, start_time, end_time, status) VALUES (seq_slots.NEXTVAL, seq_rooms.CURRVAL, '11:00', '12:00', 'open');
COMMIT;

-- NOTE: use `node scripts/seed-users.js` (see README) to create the demo
-- accounts below with correctly hashed passwords + security answers:
--   admin@slothive.edu       / Admin@123     — Admin (System Admin)
--   shobon.ahmed@slothive.edu/ Teacher@123   — Prof. Shobon Ahmed (teacher)
--   azizul.haque@slothive.edu/ Student@123   — Azizul Haque (student, ID 221-15-4501)
--   rahim.uddin@slothive.edu / Student@123   — Rahim Uddin (student, ID 221-15-4502)
