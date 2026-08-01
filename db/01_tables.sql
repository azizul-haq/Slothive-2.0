-- =========================================================
-- SlotHive — Oracle 11g Schema (run connected as the SLOTHIVE user)
-- =========================================================

CREATE TABLE security_questions (
  question_id       NUMBER(10)    NOT NULL,
  question_text     VARCHAR2(200) NOT NULL,
  is_active         NUMBER(1)     DEFAULT 1 NOT NULL,
  CONSTRAINT pk_security_questions PRIMARY KEY (question_id),
  CONSTRAINT uq_security_questions_text UNIQUE (question_text)
);

CREATE TABLE users (
  user_id                    NUMBER(10)       NOT NULL,
  role                       VARCHAR2(10)     NOT NULL CHECK (role IN ('student','teacher','admin')),
  email                      VARCHAR2(150)    NOT NULL,
  password_hash              VARCHAR2(255)    NOT NULL,
  full_name                  VARCHAR2(150)    NOT NULL,
  phone                      VARCHAR2(30),
  avatar_initials            VARCHAR2(4),
  status                     VARCHAR2(12)     DEFAULT 'active' NOT NULL
                               CHECK (status IN ('active','deactivated','pending_otp')),
  is_verified                NUMBER(1)        DEFAULT 0 NOT NULL,
  otp_code                   VARCHAR2(6),
  otp_expires_at             TIMESTAMP,
  security_question_id       NUMBER(10),
  custom_security_question   VARCHAR2(200),
  security_answer_hash       VARCHAR2(255)    NOT NULL,
  reset_attempt_count        NUMBER(3)        DEFAULT 0 NOT NULL,
  reset_locked_until         TIMESTAMP,
  created_at                 TIMESTAMP        DEFAULT SYSTIMESTAMP NOT NULL,
  updated_at                 TIMESTAMP        DEFAULT SYSTIMESTAMP NOT NULL,
  CONSTRAINT pk_users PRIMARY KEY (user_id),
  CONSTRAINT uq_users_email UNIQUE (email),
  CONSTRAINT fk_users_security_question FOREIGN KEY (security_question_id) REFERENCES security_questions(question_id),
  CONSTRAINT chk_users_question_source CHECK (
    (security_question_id IS NOT NULL AND custom_security_question IS NULL) OR
    (security_question_id IS NULL AND custom_security_question IS NOT NULL)
  )
);

CREATE TABLE students (
  student_id        NUMBER(10)    NOT NULL,
  student_code      VARCHAR2(20)  NOT NULL,
  batch             VARCHAR2(10)  NOT NULL,
  department        VARCHAR2(10)  NOT NULL,
  CONSTRAINT pk_students PRIMARY KEY (student_id),
  CONSTRAINT uq_students_code UNIQUE (student_code),
  CONSTRAINT fk_students_user FOREIGN KEY (student_id) REFERENCES users(user_id)
);

CREATE TABLE teachers (
  teacher_id        NUMBER(10)    NOT NULL,
  teacher_code      VARCHAR2(20)  NOT NULL,
  department        VARCHAR2(10)  NOT NULL,
  designation       VARCHAR2(50),
  qualification     VARCHAR2(150),
  specialization    VARCHAR2(150),
  office_room       VARCHAR2(20),
  joined_date       DATE,
  CONSTRAINT pk_teachers PRIMARY KEY (teacher_id),
  CONSTRAINT uq_teachers_code UNIQUE (teacher_code),
  CONSTRAINT fk_teachers_user FOREIGN KEY (teacher_id) REFERENCES users(user_id)
);

CREATE TABLE courses (
  course_id         NUMBER(10)    NOT NULL,
  course_code       VARCHAR2(20)  NOT NULL,
  course_name       VARCHAR2(150) NOT NULL,
  department        VARCHAR2(10)  NOT NULL,
  is_deleted        NUMBER(1)     DEFAULT 0 NOT NULL,
  created_at        TIMESTAMP     DEFAULT SYSTIMESTAMP NOT NULL,
  CONSTRAINT pk_courses PRIMARY KEY (course_id),
  CONSTRAINT uq_courses_code UNIQUE (course_code)
);
CREATE UNIQUE INDEX uq_courses_name_ci ON courses (LOWER(course_name));

CREATE TABLE rooms (
  room_id           NUMBER(10)    NOT NULL,
  teacher_id        NUMBER(10)    NOT NULL,
  course_id         NUMBER(10)    NOT NULL,
  room_number       VARCHAR2(20)  NOT NULL,
  session_date      DATE          NOT NULL,
  start_time        VARCHAR2(5)   NOT NULL,
  end_time          VARCHAR2(5)   NOT NULL,
  slot_duration_min NUMBER(4)     NOT NULL CHECK (slot_duration_min >= 10),
  status            VARCHAR2(12)  DEFAULT 'active' NOT NULL
                      CHECK (status IN ('active','archived')),
  created_at        TIMESTAMP     DEFAULT SYSTIMESTAMP NOT NULL,
  CONSTRAINT pk_rooms PRIMARY KEY (room_id),
  CONSTRAINT fk_rooms_teacher FOREIGN KEY (teacher_id) REFERENCES teachers(teacher_id),
  CONSTRAINT fk_rooms_course  FOREIGN KEY (course_id)  REFERENCES courses(course_id)
);

CREATE TABLE slots (
  slot_id           NUMBER(10)    NOT NULL,
  room_id           NUMBER(10)    NOT NULL,
  start_time        VARCHAR2(5)   NOT NULL,
  end_time          VARCHAR2(5)   NOT NULL,
  status            VARCHAR2(10)  DEFAULT 'open' NOT NULL
                      CHECK (status IN ('open','booked')),
  CONSTRAINT pk_slots PRIMARY KEY (slot_id),
  CONSTRAINT fk_slots_room FOREIGN KEY (room_id) REFERENCES rooms(room_id)
);

CREATE TABLE bookings (
  booking_id        NUMBER(10)    NOT NULL,
  slot_id           NUMBER(10)    NOT NULL,
  student_id        NUMBER(10)    NOT NULL,
  booking_type      VARCHAR2(10)  NOT NULL CHECK (booking_type IN ('individual','group')),
  topic             VARCHAR2(250) NOT NULL,
  token             VARCHAR2(12)  NOT NULL,
  status            VARCHAR2(12)  DEFAULT 'confirmed' NOT NULL
                      CHECK (status IN ('confirmed','completed','cancelled','expired')),
  created_at        TIMESTAMP     DEFAULT SYSTIMESTAMP NOT NULL,
  CONSTRAINT pk_bookings PRIMARY KEY (booking_id),
  CONSTRAINT uq_bookings_token UNIQUE (token),
  CONSTRAINT uq_bookings_slot UNIQUE (slot_id),
  CONSTRAINT fk_bookings_slot    FOREIGN KEY (slot_id)    REFERENCES slots(slot_id),
  CONSTRAINT fk_bookings_student FOREIGN KEY (student_id) REFERENCES students(student_id)
);

CREATE TABLE booking_members (
  booking_id        NUMBER(10)    NOT NULL,
  student_code      VARCHAR2(20)  NOT NULL,
  student_name      VARCHAR2(150) NOT NULL,
  CONSTRAINT pk_booking_members PRIMARY KEY (booking_id, student_code),
  CONSTRAINT fk_bm_booking FOREIGN KEY (booking_id) REFERENCES bookings(booking_id)
);

CREATE TABLE waitlist (
  waitlist_id       NUMBER(10)    NOT NULL,
  room_id           NUMBER(10)    NOT NULL,
  student_id        NUMBER(10)    NOT NULL,
  created_at        TIMESTAMP     DEFAULT SYSTIMESTAMP NOT NULL,
  CONSTRAINT pk_waitlist PRIMARY KEY (waitlist_id),
  CONSTRAINT uq_waitlist_room_student UNIQUE (room_id, student_id),
  CONSTRAINT fk_waitlist_room FOREIGN KEY (room_id) REFERENCES rooms(room_id),
  CONSTRAINT fk_waitlist_student FOREIGN KEY (student_id) REFERENCES students(student_id)
);

CREATE TABLE counseling_threads (
  thread_id         NUMBER(10)    NOT NULL,
  student_id        NUMBER(10)    NOT NULL,
  teacher_id        NUMBER(10)    NOT NULL,
  title             VARCHAR2(150) NOT NULL,
  created_at        TIMESTAMP     DEFAULT SYSTIMESTAMP NOT NULL,
  CONSTRAINT pk_threads PRIMARY KEY (thread_id),
  CONSTRAINT fk_threads_student FOREIGN KEY (student_id) REFERENCES students(student_id),
  CONSTRAINT fk_threads_teacher FOREIGN KEY (teacher_id) REFERENCES teachers(teacher_id)
);

CREATE TABLE counseling_sessions (
  session_id        NUMBER(10)    NOT NULL,
  thread_id         NUMBER(10)    NOT NULL,
  title             VARCHAR2(150) NOT NULL,
  topic_category    VARCHAR2(30)  NOT NULL,
  note              CLOB,
  session_date      DATE          NOT NULL,
  session_time      VARCHAR2(5)   NOT NULL,
  status            VARCHAR2(12)  DEFAULT 'scheduled' NOT NULL
                      CHECK (status IN ('scheduled','completed')),
  follow_up_needed  NUMBER(1)     DEFAULT 0 NOT NULL,
  created_at        TIMESTAMP     DEFAULT SYSTIMESTAMP NOT NULL,
  CONSTRAINT pk_sessions PRIMARY KEY (session_id),
  CONSTRAINT fk_sessions_thread FOREIGN KEY (thread_id) REFERENCES counseling_threads(thread_id)
);

CREATE TABLE feedback (
  feedback_id       NUMBER(10)    NOT NULL,
  student_id        NUMBER(10)    NOT NULL,
  teacher_id        NUMBER(10)    NOT NULL,
  rating            NUMBER(1)     NOT NULL CHECK (rating BETWEEN 1 AND 5),
  feedback_comment  VARCHAR2(1000),
  created_at        TIMESTAMP     DEFAULT SYSTIMESTAMP NOT NULL,
  CONSTRAINT pk_feedback PRIMARY KEY (feedback_id),
  CONSTRAINT fk_feedback_student FOREIGN KEY (student_id) REFERENCES students(student_id),
  CONSTRAINT fk_feedback_teacher FOREIGN KEY (teacher_id) REFERENCES teachers(teacher_id)
);

CREATE TABLE notifications (
  notification_id   NUMBER(10)    NOT NULL,
  user_id           NUMBER(10)    NOT NULL,
  type              VARCHAR2(20)  NOT NULL,
  message           VARCHAR2(300) NOT NULL,
  is_read           NUMBER(1)     DEFAULT 0 NOT NULL,
  created_at        TIMESTAMP     DEFAULT SYSTIMESTAMP NOT NULL,
  CONSTRAINT pk_notifications PRIMARY KEY (notification_id),
  CONSTRAINT fk_notif_user FOREIGN KEY (user_id) REFERENCES users(user_id)
);

CREATE TABLE activity_log (
  log_id            NUMBER(10)    NOT NULL,
  actor_user_id     NUMBER(10),
  action            VARCHAR2(300) NOT NULL,
  entity_type       VARCHAR2(30),
  entity_id         NUMBER(10),
  created_at        TIMESTAMP     DEFAULT SYSTIMESTAMP NOT NULL,
  CONSTRAINT pk_activity_log PRIMARY KEY (log_id),
  CONSTRAINT fk_activity_actor FOREIGN KEY (actor_user_id) REFERENCES users(user_id)
);

CREATE TABLE sessions (
  session_token     VARCHAR2(64)  NOT NULL,
  user_id           NUMBER(10)    NOT NULL,
  created_at        TIMESTAMP     DEFAULT SYSTIMESTAMP NOT NULL,
  expires_at        TIMESTAMP     NOT NULL,
  CONSTRAINT pk_user_sessions PRIMARY KEY (session_token),
  CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users(user_id)
);

CREATE TABLE password_reset_tokens (
  reset_token       VARCHAR2(64)  NOT NULL,
  user_id           NUMBER(10)    NOT NULL,
  created_at        TIMESTAMP     DEFAULT SYSTIMESTAMP NOT NULL,
  expires_at        TIMESTAMP     NOT NULL,
  used_at           TIMESTAMP,
  CONSTRAINT pk_password_reset_tokens PRIMARY KEY (reset_token),
  CONSTRAINT fk_reset_tokens_user FOREIGN KEY (user_id) REFERENCES users(user_id)
);
