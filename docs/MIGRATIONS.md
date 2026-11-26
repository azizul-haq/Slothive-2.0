# SlotHive 2.0 — Database Migrations & Oracle 11g Setup Guide

This document provides an ordered inventory of all database migrations and a comprehensive guide for deploying SlotHive 2.0 onto a fresh Oracle Database instance (Oracle Database 11g Release 2 Express Edition `XE` or Enterprise / Standard Edition).

---

## 1. Prerequisites & Schema Provisioning

### 1.1 Oracle Database 11g R2 Requirements
- **Compatible Editions**: Oracle 11g R2 (11.2.0.2+ XE), Oracle 12c, 19c, 21c, 23c.
- **Oracle Client**: Node.js `oracledb` thin mode (native JavaScript driver, requires no Oracle Instant Client binary) or thick mode with Instant Client 11.2+.
- **Database Character Set**: `AL32UTF8` recommended.

### 1.2 Creating the `SLOTHIVE` Database User
Log in as `SYS` or `SYSTEM` using SQL*Plus:

```sql
sqlplus sys/YourSysPassword@localhost:1521/XE as sysdba
```

Execute the following DDL commands to create the dedicated application user and grant necessary privileges:

```sql
-- Create application user
CREATE USER slothive IDENTIFIED BY slothive123
  DEFAULT TABLESPACE users
  TEMPORARY TABLESPACE temp
  QUOTA UNLIMITED ON users;

-- Grant minimal necessary privileges
GRANT CREATE SESSION TO slothive;
GRANT CREATE TABLE TO slothive;
GRANT CREATE VIEW TO slothive;
GRANT CREATE SEQUENCE TO slothive;
GRANT CREATE TRIGGER TO slothive;
GRANT CREATE PROCEDURE TO slothive;

COMMIT;
EXIT;
```

### 1.3 Configuring Environment Variables
Create or update `.env` in the project root:

```env
PORT=3000
NODE_ENV=production
ORACLE_USER=slothive
ORACLE_PASSWORD=slothive123
ORACLE_CONN_STR=localhost:1521/XE
SESSION_SECRET=your-random-64-char-hex-session-secret-key
ADMIN_BOOTSTRAP_EMAIL=admin@slothive.edu
ADMIN_BOOTSTRAP_PASSWORD=AdminPass123!
```

---

## 2. Ordered Migration Inventory

Execute the following migrations in numerical order. Each file is located in the `db/` directory.

| # | File Name | Target / Module | Description |
| :-: | :--- | :--- | :--- |
| **01** | `01_tables.sql` | Core Schema | Creates base tables: `SECURITY_QUESTIONS`, `USERS`, `STUDENTS`, `TEACHERS`, `COURSES`, `ROOMS`, `SLOTS`, `BOOKINGS`, `BOOKING_MEMBERS`, `COUNSELING_SESSIONS`, `COUNSELING_THREADS`, `NOTIFICATIONS`, `ACTIVITY_LOG`. |
| **02** | `02_sequences_triggers.sql` | Sequences & Auto-Increment | Creates Oracle sequences (`seq_users`, `seq_rooms`, etc.) and `BEFORE INSERT` triggers to simulate auto-incrementing primary keys on Oracle 11g. |
| **03** | `03_indexes.sql` | Base Indexes | Foreign key covering indexes, search indexes on email and tokens, and composite indexes on room dates and booking statuses. |
| **04** | `04_seed_data.sql` | Seed Data | Seeds standard security questions bank, sample academic departments, demo courses (`CS101`, `CS301`, etc.), and default accounts. |
| **05** | `05_profile_uploads.sql` | User Profiles | Adds `avatar_path VARCHAR2(255)` to `USERS` and `id_card_path VARCHAR2(255)` to `STUDENTS` for local file storage references. |
| **06** | `06_teacher_courses.sql` | Faculty Assignments | Creates junction table `TEACHER_COURSES(teacher_id, course_id, assigned_at)` and associated foreign key constraints and indexes. |
| **07** | `07_activity_log_type.sql` | Audit Categorization | Adds `activity_type VARCHAR2(50)` and `actor_role VARCHAR2(20)` to `ACTIVITY_LOG` for standardized auditing and filtering. |
| **08** | `08_presentation_submissions.sql` | TODO-ADM-04 (Deliverables) | Adds `submission_deadline TIMESTAMP` to `ROOMS`, creates `SUBMISSIONS` table, `SUBMISSION_FILES` table, sequences, and status indexes. |
| **09** | `09_system_settings.sql` | TODO-ADM-10 (Settings) | Creates `SYSTEM_SETTINGS` table (`setting_key PK`, `setting_value`, `setting_type`, `description`, `updated_at`, `updated_by`) with default seed values (`MAX_UPLOAD_MB=25`, `ALLOW_STUDENT_SIGNUP=1`). |
| **10** | `10_activity_log_hash_chain.sql` | TODO-ADM-10 (Audit Chain) | Adds `prev_hash VARCHAR2(64)` and `entry_hash VARCHAR2(64)` to `ACTIVITY_LOG` to support cryptographic SHA-256 tamper-evident chaining. |
| **11** | `11_must_change_password.sql` | TODO-ADM-01 (User Provisioning) | Adds `must_change_password NUMBER(1) DEFAULT 0 NOT NULL` to `USERS` to force password changes on first login or after admin reset. |
| **12** | `12_id_card_verification.sql` | TODO-ADM-02 (ID Queue) | Adds `verification_status VARCHAR2(10) DEFAULT 'pending'`, `verification_note VARCHAR2(255)`, `verified_by NUMBER(10)`, and `verified_at TIMESTAMP` to `STUDENTS`. |
| **13** | `13_rooms_maintenance_and_blackouts.sql` | TODO-ADM-03 (Room Overrides) | Adds `is_maintenance NUMBER(1) DEFAULT 0` and `maintenance_note VARCHAR2(255)` to `ROOMS`; creates `BLACKOUT_DATES` table, sequence, and indexes. |
| **14** | `14_dashboard_alert_indexes.sql` | Control Center (Alerts) | High-performance covering indexes for dashboard control center queries (`idx_students_verif`, `idx_rooms_maint_date`, `idx_counseling_followup_overdue`, `idx_users_locked`). |
| **15** | `15_announcements.sql` | Broadcast Notices | Creates `ANNOUNCEMENTS` table, sequence `seq_announcements`, and indexes (`idx_announcements_audience`, `idx_announcements_active`). |
| **16** | `16_sprint1_schema.sql` | Sprint 1 Schema Align | Schema alignment, check constraints, default settings, and notification types. |
| **17** | `17_task_s1_foundation.sql` | Task S1 Foundation | Physical rooms catalog (`ROOMS_CATALOG`), active booking unique index (`uq_active_booking_slot`), and core system configuration keys. |
| **18** | `18_counseling_overhaul.sql` | Counselling Overhaul | Extended statuses, categories, note fields, and thread relationships. |
| **19** | `19_submissions_rubrics.sql` | Submissions & Rubrics | Initial rubrics schema and submission marks junction table. |
| **20** | `20_booking_cancellation.sql` | Booking Lifecycle | Cancellation audit reasons and slot status transitions. |
| **21** | `21_attendance.sql` | Task S3 QR & Attendance | `ATTENDANCE` table (`booking_id UNIQUE`, status `present|late|absent|excused`, `marked_by`, `marked_at`), no-show counters, and check-in window settings. |
| **22** | `22_scheduler_reminders.sql` | Task S4 Background Sched | `REMINDER_LOG` table with composite UNIQUE key on `(entity_type, entity_id, kind)` for idempotent 24h/1h reminders. |
| **23** | `23_waitlist_provisional.sql` | Task S5 FIFO Waitlist | FIFO waitlist schema (`WAITLIST`), provisional booking statuses (`provisional`, `offer_expires_at`), and atomic offer promotions. |
| **24** | `24_counseling_hardening.sql` | Task S6 Counselling Hardening | `COUNSELING_AVAILABILITY` and `COUNSELING_UNAVAILABLE_DATES` tables, active slot uniqueness index, and appointment state machine. |
| **25** | `25_counseling_notes_privacy.sql` | Task S7 Privacy & Followups | `SESSION_NOTES` with visibility isolation (`private|shared`), `FOLLOW_UPS` table with SLA tracking, and anonymized rating aggregation. |
| **26** | `26_submission_versions_rubrics.sql` | Task S8 Immutable Versions | `SUBMISSION_VERSIONS` and `SUBMISSION_VERSION_FILES` tables, header lifecycle status machine, rubric evaluation criteria, and 20MB file validation. |

---

## 3. Step-by-Step Fresh Installation

### Method A: Automated Migration via SQL*Plus (Recommended for DBAs)

1. Connect to the database as the `SLOTHIVE` application user:
   ```bash
   sqlplus slothive/slothive123@localhost:1521/XE
   ```

2. Execute the migrations sequentially using `@`:
   ```sql
   @db/01_tables.sql
   @db/02_sequences_triggers.sql
   @db/03_indexes.sql
   @db/04_seed_data.sql
   @db/05_profile_uploads.sql
   @db/06_teacher_courses.sql
   @db/07_activity_log_type.sql
   @db/08_presentation_submissions.sql
   @db/09_system_settings.sql
   @db/10_activity_log_hash_chain.sql
   @db/11_must_change_password.sql
   @db/12_id_card_verification.sql
   @db/13_rooms_maintenance_and_blackouts.sql
   @db/14_dashboard_alert_indexes.sql
   @db/15_announcements.sql
   @db/16_sprint1_schema.sql
   @db/17_task_s1_foundation.sql
   @db/18_counseling_overhaul.sql
   @db/19_submissions_rubrics.sql
   @db/20_booking_cancellation.sql
   @db/21_attendance.sql
   @db/22_scheduler_reminders.sql
   @db/23_waitlist_provisional.sql
   @db/24_counseling_hardening.sql
   @db/25_counseling_notes_privacy.sql
   @db/26_submission_versions_rubrics.sql
   ```

3. Commit and exit:
   ```sql
   COMMIT;
   EXIT;
   ```

---

### Method B: Migration via Node.js Migration Scripts

SlotHive provides idempotent Node.js migration runners for migrations 08 through 15:

```bash
# 1. Base schema & seeds (if using existing baseline DB)
node scripts/migrate-submissions.js
node scripts/migrate-10.js
node scripts/migrate-11.js
node scripts/migrate-12.js
node scripts/migrate-13.js
node scripts/migrate-14.js
node scripts/migrate-15.js
```

Each script safely verifies object existence before executing `ALTER TABLE` or `CREATE TABLE/SEQUENCE`, preventing failure if run multiple times.

---

## 4. Bootstrapping Default Admin & Seed Users

If `04_seed_data.sql` was executed, standard accounts are available:

- **Admin Account**:
  - Email: `admin@slothive.edu`
  - Password: `Password123!`
  - Role: `admin`
- **Sample Teacher Account**:
  - Email: `teacher1@slothive.edu`
  - Password: `Password123!`
  - Role: `teacher`
- **Sample Student Account**:
  - Email: `student1@slothive.edu`
  - Password: `Password123!`
  - Role: `student`

To seed additional realistic demo users and faculty course allocations, run:
```bash
node scripts/seed-users.js
```

---

## 5. Verification & Health Check

After running migrations, verify that all tables and sequences are present and healthy:

1. **Run the Full Automated Test Suite**:
   ```bash
   npm test
   ```
   *Expected output*: `529 Passed, 0 Failed` with exit code `0`.

2. **Verify System Health API Endpoint**:
   Start the application server:
   ```bash
   npm start
   ```
   In another terminal, test `/api/health`:
   ```bash
   curl -i http://localhost:3000/api/health
   ```
   *Expected response*: `HTTP/1.1 200 OK`, `{"status":"ok","db":"ok"}`.
