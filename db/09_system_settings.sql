-- 09_system_settings.sql
-- Global System Settings & Configuration for SlotHive

CREATE TABLE system_settings (
  setting_key   VARCHAR2(50)   NOT NULL,
  setting_value VARCHAR2(255)  NOT NULL,
  value_type    VARCHAR2(10)   DEFAULT 'string' NOT NULL,
  min_value     NUMBER,
  max_value     NUMBER,
  description   VARCHAR2(255),
  updated_by    NUMBER(10),
  updated_at    TIMESTAMP      DEFAULT SYSTIMESTAMP NOT NULL,
  CONSTRAINT pk_system_settings PRIMARY KEY (setting_key),
  CONSTRAINT chk_settings_type CHECK (value_type IN ('int', 'bool', 'string')),
  CONSTRAINT fk_settings_user FOREIGN KEY (updated_by) REFERENCES users(user_id)
);

-- Seed initial default settings based on hardcoded defaults
INSERT INTO system_settings (setting_key, setting_value, value_type, min_value, max_value, description)
VALUES ('MAX_GROUP_SIZE', '5', 'int', 1, 20, 'Maximum number of students permitted in a group presentation booking (including the leader).');

INSERT INTO system_settings (setting_key, setting_value, value_type, min_value, max_value, description)
VALUES ('MIN_SLOT_MINUTES', '10', 'int', 5, 120, 'Minimum allowed duration for an individual presentation slot (in minutes).');

INSERT INTO system_settings (setting_key, setting_value, value_type, min_value, max_value, description)
VALUES ('DEFAULT_DEADLINE_DAYS', '3', 'int', 1, 30, 'Default submission deadline offset (in days) after the presentation session date.');

INSERT INTO system_settings (setting_key, setting_value, value_type, min_value, max_value, description)
VALUES ('LOGIN_MAX_ATTEMPTS', '15', 'int', 3, 100, 'Maximum failed login attempts allowed within the rate-limiting window before temporary lockout.');

INSERT INTO system_settings (setting_key, setting_value, value_type, min_value, max_value, description)
VALUES ('LOGIN_WINDOW_MINUTES', '15', 'int', 1, 120, 'Duration of the rate-limiting monitoring window (in minutes) for failed login tracking.');

INSERT INTO system_settings (setting_key, setting_value, value_type, min_value, max_value, description)
VALUES ('MAX_UPLOAD_MB', '25', 'int', 1, 100, 'Maximum allowed file size (in megabytes) for individual presentation file uploads.');

COMMIT;
