-- Migration 11: Add must_change_password flag to USERS table
-- Used to enforce forced password changes on next login for newly created users
-- or after administrative password resets.

ALTER TABLE users ADD (
  must_change_password NUMBER(1) DEFAULT 0 NOT NULL
);
