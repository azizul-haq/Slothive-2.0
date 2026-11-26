-- 15_announcements.sql
-- Admin Announcements / Broadcast notices table, sequence, and indexes

CREATE SEQUENCE seq_announcements START WITH 1 INCREMENT BY 1 NOCACHE;

CREATE TABLE announcements (
  announcement_id NUMBER(10) PRIMARY KEY,
  title           VARCHAR2(150) NOT NULL,
  body            VARCHAR2(2000) NOT NULL,
  audience        VARCHAR2(20) NOT NULL CHECK (audience IN ('all', 'students', 'teachers')),
  department      VARCHAR2(100) NULL,
  priority        VARCHAR2(10) DEFAULT 'normal' NOT NULL CHECK (priority IN ('normal', 'urgent')),
  starts_at       TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
  expires_at      TIMESTAMP NULL,
  created_by      NUMBER(10) NOT NULL REFERENCES users(user_id),
  created_at      TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
  is_active       NUMBER(1) DEFAULT 1 NOT NULL CHECK (is_active IN (0, 1))
);

CREATE INDEX idx_announcements_active ON announcements(is_active, audience, priority, starts_at, expires_at);
CREATE INDEX idx_announcements_created ON announcements(created_at);
