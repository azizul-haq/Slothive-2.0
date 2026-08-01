-- Admin-managed teacher <-> course assignments. Once a course is assigned to
-- a teacher here, the teacher can use it (e.g. when creating a room) without
-- needing any additional (admin-only) permission.
-- Run this after 01_tables.sql (and after 04_seed_data.sql on an existing DB).

CREATE TABLE teacher_courses (
  teacher_id        NUMBER(10)    NOT NULL,
  course_id         NUMBER(10)    NOT NULL,
  assigned_at       TIMESTAMP     DEFAULT SYSTIMESTAMP NOT NULL,
  CONSTRAINT pk_teacher_courses PRIMARY KEY (teacher_id, course_id),
  CONSTRAINT fk_tc_teacher FOREIGN KEY (teacher_id) REFERENCES teachers(teacher_id),
  CONSTRAINT fk_tc_course  FOREIGN KEY (course_id)  REFERENCES courses(course_id)
);

-- Backfill: assign every existing active course to every existing teacher so
-- current teachers aren't suddenly locked out of courses they were already
-- using. Remove this INSERT if you'd rather start with a clean slate and
-- have the admin assign courses manually.
INSERT INTO teacher_courses (teacher_id, course_id)
  SELECT t.teacher_id, c.course_id
    FROM teachers t CROSS JOIN courses c
   WHERE c.is_deleted = 0;
COMMIT;
