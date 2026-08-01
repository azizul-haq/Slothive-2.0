# SlotHive — Full Project Build Prompt

> This document is the single source of truth for building SlotHive from the approved HTML/Tailwind prototype into a real, working application. It is written to be handed to a developer (or an AI coding assistant) with nothing left to guess. If something isn't in this document, treat it as **not in scope** rather than improvising.

---

## 0. Ground Rules (read first)

- **No frontend framework.** No React, Vue, Angular, Svelte, jQuery. Plain HTML + CSS + vanilla JavaScript (ES modules in the browser).
- **No backend framework.** No Express, Fastify, Koa, NestJS. Use Node.js core modules only: `http`, `url`, `crypto`, `fs`, `path`, `querystring`. Build a minimal router yourself (see §13.2).
- **No ORM / query builder.** Use the official `oracledb` Node driver with hand-written parameterized SQL (bind variables only — never string-concatenated SQL).
- **Tailwind CSS is allowed** (explicitly named tech) — use the Tailwind CLI to compile a static `output.css` for production; do not ship the CDN `<script>` build.
- **Database: Oracle 11g.** This matters because 11g has **no `IDENTITY` columns, no `JSON` type, no `FETCH FIRST` clause** — the schema and queries in this doc are written to be 11g-safe (sequences + triggers for PKs, `ROWNUM`/subqueries for pagination, `VARCHAR2`/`CLOB` instead of JSON columns).
- This document is derived directly from the approved prototype (`slothive-prototype.html`). Every screen, field, button, and state in that file is treated as a requirement unless explicitly marked "prototype-only" below.

---

## 1. Project Summary

**SlotHive** is a university presentation-slot booking and counseling-tracking platform with three roles:

| Role | Core purpose |
|---|---|
| **Student** | Browse open presentation slots, book individually or as a group, track bookings/history, view counseling notes from teachers, leave feedback. |
| **Teacher** | Create presentation rooms with auto-generated time slots, manage bookings, view a schedule calendar, log counseling sessions with students. |
| **Admin** | Manage user accounts, manage the course catalog, oversee all bookings, generate reports, view system/activity logs, view analytics. |

Booking is **first-come, first-served** — no approval step. A confirmed booking produces a **booking token** (short alphanumeric code, e.g. `SH-4F2A`) shown with a QR placeholder.

---

## 2. Explicit Tech Stack

| Layer | Technology | Notes |
|---|---|---|
| Markup | HTML5 | Multi-page app (MPA) — one `.html` file per role area, not a single-page hash router (the prototype's single-file `.screen` toggling was a *prototyping* shortcut; build real, separate pages served by routes, see §13.1). |
| Styling | CSS3 + Tailwind CSS (CLI build) | Reuse the prototype's custom color tokens as a `tailwind.config.js` theme extension. |
| Client JS | Vanilla JavaScript (ES modules), `fetch()` for all API calls | No bundler required; use native `<script type="module">`. |
| Icons | Tabler Icons (webfont, as in prototype) | |
| Fonts | Inter (UI), JetBrains Mono (tokens/codes/numbers) | |
| Server runtime | Node.js (LTS), core `http` module only | No Express. |
| Server language | Plain JavaScript (CommonJS or ESM — pick one, be consistent) | |
| Database driver | `oracledb` (node-oracledb) | Use a connection pool (`oracledb.createPool`), never a raw single connection per request. |
| Database | Oracle Database 11g | See §5 for 11g-safe DDL. |
| Sessions | Server-side session table in Oracle + `httpOnly`, `secure`, `sameSite=Lax` cookie holding a random session token | No JWT unless you specifically want it — session-in-DB is simpler to reason about and to force-revoke (admin deactivating a user should kill their session). |
| Password hashing | Node's built-in `crypto.scrypt` (avoids adding a bcrypt native dependency) | |
| Email (OTP delivery) | Node's built-in `net`/`tls` via a minimal SMTP client, **or** a documented external SMTP relay (Anthropic guidance: pick one and document credentials in `.env`, do not hardcode) | |
| Environment config | `.env` file, loaded manually (parse it yourself — no `dotenv` package, per "no framework/library" spirit) OR explicitly allow `dotenv` as a tiny utility exception — **decide and note in README**, don't leave ambiguous. |

---

## 3. System Architecture

```
                         ┌─────────────────────────┐
   Browser (Student /    │   Static HTML/CSS/JS     │
   Teacher / Admin)  ───▶│   served by Node http    │
                         └───────────┬─────────────┘
                                     │ fetch() JSON over HTTPS
                                     ▼
                         ┌─────────────────────────┐
                         │  Node.js core http       │
                         │  server + hand-rolled    │
                         │  router (§13.2)          │
                         │  - auth middleware        │
                         │  - role guard middleware  │
                         │  - route handlers         │
                         └───────────┬─────────────┘
                                     │ oracledb (bind vars, pooled)
                                     ▼
                         ┌─────────────────────────┐
                         │   Oracle 11g Database    │
                         │   (schema in §5)          │
                         └─────────────────────────┘
```

- Every browser page is a static `.html` file. Client JS on each page calls a JSON REST API under `/api/...`.
- The server never renders HTML server-side (no templating) — it only serves static files and JSON.
- Auth state travels via an `httpOnly` session cookie; the client JS never sees the raw session token.

---

## 4. Repository / Folder Structure

```
slothive/
├── .env                        # DB creds, SMTP creds, session secret (never committed)
├── .env.example
├── package.json                # deps: oracledb  (+ optionally dotenv — decide, see §2)
├── README.md
├── db/
│   ├── 01_tables.sql            # DDL from §5
│   ├── 02_sequences_triggers.sql
│   ├── 03_indexes.sql
│   ├── 04_seed_data.sql         # demo data matching prototype (Azizul Haque, Prof. Shobon, etc.)
│   └── migrations/              # any future schema changes, numbered
├── public/                      # everything Node serves statically
│   ├── auth/
│   │   ├── login.html
│   │   ├── signup.html
│   │   └── forgot-password.html
│   ├── student/
│   │   ├── dashboard.html
│   │   ├── browse.html
│   │   ├── bookings.html
│   │   ├── counseling.html
│   │   ├── history.html
│   │   ├── feedback.html
│   │   └── profile.html
│   ├── teacher/
│   │   ├── dashboard.html
│   │   ├── rooms.html
│   │   ├── create-room.html
│   │   ├── bookings.html
│   │   ├── calendar.html
│   │   ├── counseling.html
│   │   └── profile.html
│   ├── admin/
│   │   ├── dashboard.html
│   │   ├── users.html
│   │   ├── courses.html
│   │   ├── bookings.html
│   │   ├── reports.html
│   │   ├── activity.html
│   │   ├── analytics.html
│   │   └── profile.html
│   ├── shared/
│   │   ├── sidebar.js            # renders nav based on role, injected into every app page
│   │   ├── topbar.js             # search + notifications bell + avatar
│   │   ├── modals.js             # booking modal, token modal, group-detail modal
│   │   ├── toast.js
│   │   ├── api.js                # thin fetch() wrapper, adds credentials, parses JSON, handles 401
│   │   └── auth-guard.js         # redirects to /auth/login.html if session invalid
│   ├── css/
│   │   ├── input.css             # Tailwind directives + prototype's custom component classes
│   │   └── output.css            # generated by Tailwind CLI — build artifact, gitignored
│   └── tailwind.config.js
├── server/
│   ├── index.js                  # entry point: creates http server, DB pool, starts listening
│   ├── router.js                 # minimal path+method router (§13.2)
│   ├── db/
│   │   └── pool.js               # oracledb.createPool wrapper
│   ├── middleware/
│   │   ├── session.js            # reads/writes session cookie, attaches req.user
│   │   ├── requireRole.js        # guard: student/teacher/admin
│   │   └── static.js             # serves /public with correct content-types
│   ├── lib/
│   │   ├── password.js           # scrypt hash/verify (also reused for security-answer hashing)
│   │   ├── token.js               # random session tokens, booking tokens (SH-XXXX), password-reset tokens
│   │   ├── otp.js                 # generate + verify 6-digit OTP — used ONLY for signup email verification (§7.2)
│   │   ├── securityAnswer.js      # normalize (trim/collapse-whitespace/lowercase) + hash/verify security-question answers
│   │   └── mailer.js
│   └── routes/
│       ├── auth.routes.js
│       ├── student.routes.js
│       ├── teacher.routes.js
│       ├── admin.routes.js
│       ├── booking.routes.js
│       ├── room.routes.js
│       ├── course.routes.js
│       ├── counseling.routes.js
│       ├── feedback.routes.js
│       └── notification.routes.js
└── tests/
    ├── db/                       # DDL smoke tests
    └── api/                      # route-level tests (use Node's built-in `node:test`)
```

---

## 5. Database Design (Oracle 11g)

11g has no `IDENTITY`, so every PK uses a `SEQUENCE` + a `BEFORE INSERT` `TRIGGER`. Booleans are modeled as `NUMBER(1)` (0/1) or `VARCHAR2(1)` `'Y'/'N'` — pick one convention and use it everywhere (this doc uses `NUMBER(1)`).

### 5.1 Core tables

```sql
-- SECURITY_QUESTIONS: admin-curated bank of selectable questions ("Select or set" —
-- selecting from this bank is the common path; users may also write their own custom question,
-- see users.custom_security_question below)
CREATE TABLE security_questions (
  question_id       NUMBER(10)    NOT NULL,
  question_text     VARCHAR2(200) NOT NULL,
  is_active         NUMBER(1)     DEFAULT 1 NOT NULL,
  CONSTRAINT pk_security_questions PRIMARY KEY (question_id),
  CONSTRAINT uq_security_questions_text UNIQUE (question_text)
);
-- Seed with ~6-8 standard questions, e.g.:
--   'What was the name of your first school?'
--   'What is your mother's maiden name?'
--   'What was the name of your childhood best friend?'
--   'What was your first pet's name?'
--   'What city were you born in?'
--   'What was the model of your first phone?'

-- USERS: one row per login-capable account, any role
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
  -- Security-question based password recovery (replaces OTP for forgot-password only;
  -- otp_code/otp_expires_at above remain in use for signup email verification, §7.2)
  security_question_id       NUMBER(10),                 -- FK to security_questions, NULL if custom question used
  custom_security_question   VARCHAR2(200),               -- used only when security_question_id IS NULL
  security_answer_hash       VARCHAR2(255)    NOT NULL,   -- scrypt hash of the normalized (trimmed, lowercased) answer
  reset_attempt_count        NUMBER(3)        DEFAULT 0 NOT NULL,  -- consecutive failed answer attempts, see §7.3
  reset_locked_until         TIMESTAMP,                   -- set when attempt_count exceeds threshold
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

-- STUDENTS: role-specific fields, 1:1 with users where role='student'
CREATE TABLE students (
  student_id        NUMBER(10)    NOT NULL,   -- = users.user_id
  student_code      VARCHAR2(20)  NOT NULL,   -- e.g. 221-15-4501
  batch             VARCHAR2(10)  NOT NULL,
  department        VARCHAR2(10)  NOT NULL,
  CONSTRAINT pk_students PRIMARY KEY (student_id),
  CONSTRAINT uq_students_code UNIQUE (student_code),
  CONSTRAINT fk_students_user FOREIGN KEY (student_id) REFERENCES users(user_id)
);

-- TEACHERS
CREATE TABLE teachers (
  teacher_id        NUMBER(10)    NOT NULL,   -- = users.user_id
  teacher_code      VARCHAR2(20)  NOT NULL,   -- e.g. TCH-2024-001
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

-- COURSES (name uniqueness is case-insensitive — enforced by function-based index)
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

-- ROOMS: a teacher-created presentation session on a given date/time window
CREATE TABLE rooms (
  room_id           NUMBER(10)    NOT NULL,
  teacher_id        NUMBER(10)    NOT NULL,
  course_id         NUMBER(10)    NOT NULL,
  room_number       VARCHAR2(20)  NOT NULL,
  session_date      DATE          NOT NULL,
  start_time        VARCHAR2(5)   NOT NULL,   -- 'HH24:MI', stored as text to match prototype's slot math
  end_time          VARCHAR2(5)   NOT NULL,
  slot_duration_min NUMBER(4)     NOT NULL CHECK (slot_duration_min >= 10),
  status            VARCHAR2(12)  DEFAULT 'active' NOT NULL
                      CHECK (status IN ('active','archived')),
  created_at        TIMESTAMP     DEFAULT SYSTIMESTAMP NOT NULL,
  CONSTRAINT pk_rooms PRIMARY KEY (room_id),
  CONSTRAINT fk_rooms_teacher FOREIGN KEY (teacher_id) REFERENCES teachers(teacher_id),
  CONSTRAINT fk_rooms_course  FOREIGN KEY (course_id)  REFERENCES courses(course_id)
);

-- SLOTS: generated automatically when a room is created (see §9.4 slot generation algorithm)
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

-- BOOKINGS: one row per confirmed slot booking (individual or group leader)
CREATE TABLE bookings (
  booking_id        NUMBER(10)    NOT NULL,
  slot_id           NUMBER(10)    NOT NULL,
  student_id        NUMBER(10)    NOT NULL,  -- leader for group bookings
  booking_type      VARCHAR2(10)  NOT NULL CHECK (booking_type IN ('individual','group')),
  topic             VARCHAR2(250) NOT NULL,
  token             VARCHAR2(12)  NOT NULL,  -- e.g. SH-4F2A
  status            VARCHAR2(12)  DEFAULT 'confirmed' NOT NULL
                      CHECK (status IN ('confirmed','completed','cancelled','expired')),
  created_at        TIMESTAMP     DEFAULT SYSTIMESTAMP NOT NULL,
  CONSTRAINT pk_bookings PRIMARY KEY (booking_id),
  CONSTRAINT uq_bookings_token UNIQUE (token),
  CONSTRAINT uq_bookings_slot UNIQUE (slot_id),  -- a slot can only ever have one active booking row (see §9.2 for cancel/rebook handling)
  CONSTRAINT fk_bookings_slot    FOREIGN KEY (slot_id)    REFERENCES slots(slot_id),
  CONSTRAINT fk_bookings_student FOREIGN KEY (student_id) REFERENCES students(student_id)
);

-- BOOKING_MEMBERS: extra members on a group booking (leader is in bookings.student_id, not duplicated here)
CREATE TABLE booking_members (
  booking_id        NUMBER(10)    NOT NULL,
  student_code      VARCHAR2(20)  NOT NULL,  -- typed in as free text in the prototype's "Add member" rows
  student_name      VARCHAR2(150) NOT NULL,
  CONSTRAINT pk_booking_members PRIMARY KEY (booking_id, student_code),
  CONSTRAINT fk_bm_booking FOREIGN KEY (booking_id) REFERENCES bookings(booking_id)
);

-- WAITLIST: students queued for a fully-booked room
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

-- COUNSELING_THREADS: groups related sessions (e.g. "Final Year Project")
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

-- COUNSELING_SESSIONS
CREATE TABLE counseling_sessions (
  session_id        NUMBER(10)    NOT NULL,
  thread_id         NUMBER(10)    NOT NULL,
  title             VARCHAR2(150) NOT NULL,
  topic_category    VARCHAR2(30)  NOT NULL,  -- Project / Assignment / Career guidance / ...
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

-- FEEDBACK: one rating per student-teacher pair (adjust if multiple allowed)
CREATE TABLE feedback (
  feedback_id       NUMBER(10)    NOT NULL,
  student_id        NUMBER(10)    NOT NULL,
  teacher_id        NUMBER(10)    NOT NULL,
  rating            NUMBER(1)     NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment           VARCHAR2(1000),
  created_at        TIMESTAMP     DEFAULT SYSTIMESTAMP NOT NULL,
  CONSTRAINT pk_feedback PRIMARY KEY (feedback_id),
  CONSTRAINT fk_feedback_student FOREIGN KEY (student_id) REFERENCES students(student_id),
  CONSTRAINT fk_feedback_teacher FOREIGN KEY (teacher_id) REFERENCES teachers(teacher_id)
);

-- NOTIFICATIONS
CREATE TABLE notifications (
  notification_id   NUMBER(10)    NOT NULL,
  user_id           NUMBER(10)    NOT NULL,
  type              VARCHAR2(20)  NOT NULL,  -- booking_confirmed / reminder / room_full / ...
  message            VARCHAR2(300) NOT NULL,
  is_read           NUMBER(1)     DEFAULT 0 NOT NULL,
  created_at        TIMESTAMP     DEFAULT SYSTIMESTAMP NOT NULL,
  CONSTRAINT pk_notifications PRIMARY KEY (notification_id),
  CONSTRAINT fk_notif_user FOREIGN KEY (user_id) REFERENCES users(user_id)
);

-- ACTIVITY_LOG: admin-visible audit trail
CREATE TABLE activity_log (
  log_id            NUMBER(10)    NOT NULL,
  actor_user_id     NUMBER(10),               -- nullable: system-generated events (e.g. auto-expiry)
  action            VARCHAR2(300) NOT NULL,
  entity_type       VARCHAR2(30),
  entity_id         NUMBER(10),
  created_at        TIMESTAMP     DEFAULT SYSTIMESTAMP NOT NULL,
  CONSTRAINT pk_activity_log PRIMARY KEY (log_id),
  CONSTRAINT fk_activity_actor FOREIGN KEY (actor_user_id) REFERENCES users(user_id)
);

-- SESSIONS: server-side session store (so admin can force-logout a deactivated user)
CREATE TABLE sessions (
  session_token     VARCHAR2(64)  NOT NULL,
  user_id           NUMBER(10)    NOT NULL,
  created_at        TIMESTAMP     DEFAULT SYSTIMESTAMP NOT NULL,
  expires_at        TIMESTAMP     NOT NULL,
  CONSTRAINT pk_sessions PRIMARY KEY (session_token),
  CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users(user_id)
);

-- PASSWORD_RESET_TOKENS: short-lived, single-use proof that a user passed the
-- security-question challenge in §7.3 step 2, required before §7.3 step 3 will run
CREATE TABLE password_reset_tokens (
  reset_token       VARCHAR2(64)  NOT NULL,
  user_id           NUMBER(10)    NOT NULL,
  created_at        TIMESTAMP     DEFAULT SYSTIMESTAMP NOT NULL,
  expires_at        TIMESTAMP     NOT NULL,     -- short TTL, e.g. +10 minutes
  used_at           TIMESTAMP,                  -- NULL until consumed; reject reuse
  CONSTRAINT pk_password_reset_tokens PRIMARY KEY (reset_token),
  CONSTRAINT fk_reset_tokens_user FOREIGN KEY (user_id) REFERENCES users(user_id)
);
```

### 5.2 Sequences + triggers (repeat this pattern for every `*_id`)

```sql
CREATE SEQUENCE seq_users START WITH 1 INCREMENT BY 1;
CREATE OR REPLACE TRIGGER trg_users_bi
BEFORE INSERT ON users
FOR EACH ROW
WHEN (NEW.user_id IS NULL)
BEGIN
  :NEW.user_id := seq_users.NEXTVAL;
END;
/
-- Repeat for: seq_courses/trg_courses_bi, seq_rooms, seq_slots, seq_bookings,
-- seq_waitlist, seq_threads, seq_sessions, seq_feedback, seq_notifications, seq_activity_log,
-- seq_security_questions/trg_security_questions_bi
-- (students/teachers do NOT get their own sequence — their PK is the users.user_id passed in explicitly)
```

### 5.3 Indexes (beyond PK/FK/unique above)

```sql
CREATE INDEX idx_rooms_teacher   ON rooms(teacher_id);
CREATE INDEX idx_rooms_date      ON rooms(session_date);
CREATE INDEX idx_slots_room      ON slots(room_id);
CREATE INDEX idx_bookings_student ON bookings(student_id);
CREATE INDEX idx_bookings_status  ON bookings(status);
CREATE INDEX idx_sessions_expires ON sessions(expires_at);
CREATE INDEX idx_notif_user_read  ON notifications(user_id, is_read);
CREATE INDEX idx_activity_created ON activity_log(created_at);
```

---

## 6. Roles & Permissions Matrix

| Action | Student | Teacher | Admin |
|---|:---:|:---:|:---:|
| Browse/book open slots | ✅ (own bookings only) | ❌ | ❌ |
| Cancel own booking | ✅ | ❌ | ❌ (view/cancel any, via Admin > Bookings) |
| Create/edit/archive a room | ❌ | ✅ (own rooms only) | ❌ |
| Mark a booking completed | ❌ | ✅ (own rooms' bookings) | ❌ |
| Log counseling session | ❌ | ✅ | ❌ |
| View own counseling notes | ✅ | ✅ (as author) | ❌ |
| Submit feedback | ✅ | ❌ | ❌ |
| Manage users (activate/deactivate) | ❌ | ❌ | ✅ |
| Manage course catalog | ❌ | ❌ | ✅ |
| View/filter all bookings | ❌ | ❌ (own only) | ✅ |
| Generate reports | ❌ | ❌ | ✅ |
| View activity log / analytics | ❌ | ❌ | ✅ |
| Edit own profile (unlocked fields) | ✅ | ✅ | ✅ |
| Edit locked fields (ID, batch/dept, email) | ❌ | ❌ | ✅ (via Users management) |

Enforce this **server-side** in every route handler via `requireRole(['student'])` etc. — never rely on the client hiding UI.

---

## 7. Authentication & Account Flows

### 7.1 Login
- Fields: email, password, role selector (student/teacher/admin tabs — the role tab is a UX hint only; the server must still verify the account's actual `role` column matches, and reject with a clear error if it doesn't, rather than silently logging into the wrong role).
- On success: create a row in `sessions`, set `httpOnly` cookie `sh_session=<token>`, redirect client to the matching dashboard.
- On failure: generic "Invalid email or password" (do not reveal which field was wrong).
- Reject login if `users.status = 'deactivated'` with a specific message ("This account has been deactivated. Contact an administrator.").

### 7.2 Signup
- Two tabs: Student / Teacher (no self-serve Admin signup — admins are seeded/created by another admin).
- Student fields: Student ID, full name, email, password, batch, department.
- Teacher fields: full name, email, password, department.
- **Security question setup (new, required step on the signup form, same screen — do not push it to a separate step):**
  - A dropdown populated from `GET /api/security-questions` (the `security_questions` bank), with a final option **"Write my own question…"** that reveals a free-text input for a custom question (`users.custom_security_question`) — this is the "select or set" requirement.
  - A text input for the answer.
  - Client-side: require a non-trivial answer (e.g. minimum 2 characters, reject pure whitespace).
  - Server-side: normalize the answer (trim, collapse whitespace, lowercase) before hashing with `crypto.scrypt`, store in `security_answer_hash`. **Never store the answer in plaintext, never log it.**
- On submit: create `users` row with `status='pending_otp'`, `is_verified=0`, plus the chosen `security_question_id` (or `custom_security_question`) and `security_answer_hash`, generate a 6-digit OTP, store `otp_code` + `otp_expires_at` (e.g. +10 minutes), email it, then show the OTP entry screen. (This signup OTP is for **email verification only** — it is unrelated to password recovery, which no longer uses OTP at all; see §7.3.)
- Account only becomes usable (`status='active'`, `is_verified=1`) after correct OTP entry.
- Student ID / Teacher ID and email must be unique — return a clear validation error identifying which field collided.

### 7.3 Forgot password (security-question based — no OTP/email step)
Replaces the prototype's OTP-grid screen entirely. Flow:

1. **Enter email.** `POST /api/auth/forgot-password/lookup { email }`.
   - If the email doesn't exist, or the account has no security question set (shouldn't happen post-signup, but defend anyway), return the **same generic response** as a successful lookup (e.g. a masked placeholder question) — do **not** reveal whether the email exists. This prevents user enumeration via the forgot-password form.
   - If it does exist, respond with the account's question text (either the bank question or their custom one) so the client can render it. Do not return anything else about the account.
2. **Answer the question.** `POST /api/auth/forgot-password/verify { email, answer }`.
   - Server normalizes the submitted answer the same way as at signup (trim, collapse whitespace, lowercase) and compares its hash to `security_answer_hash` using a constant-time comparison.
   - **Attempt limiting (replaces OTP's natural expiry as the brute-force defense):** increment `reset_attempt_count` on each wrong answer. After a threshold (e.g. 5 consecutive failures), set `reset_locked_until = SYSTIMESTAMP + INTERVAL '15' MINUTE` and reject further attempts until then, with a clear "too many attempts, try again later" message. Reset `reset_attempt_count` to 0 on a correct answer.
   - On success, issue a short-lived, single-use **reset token** (random string, e.g. stored in a small `password_reset_tokens` table or reuse `sessions`-style pattern with a `purpose='password_reset'` flag and a short TTL like 10 minutes) and return it to the client so step 3 can prove step 2 actually happened (do not let the client just call step 3 directly with only the email).
3. **Set new password.** `POST /api/auth/reset-password { resetToken, newPassword, confirmPassword }`.
   - Validate the reset token is unexpired and unused, validate password strength + confirmation match, hash and update `password_hash`, mark the reset token used, and **invalidate all existing sessions for that user** (force logout everywhere, in case the account was compromised).
   - Show a success message and redirect to login.

**Answer-matching UX note:** security answers are inherently fuzzier than a 6-digit OTP (typos, capitalization, extra spaces). The normalization above (trim/collapse-whitespace/lowercase) handles the common cases; do not attempt fuzzy/typo-tolerant matching beyond that, since it weakens the security guarantee.

### 7.4 Session handling
- Every API route (except `/api/auth/*`) runs the session middleware: look up the cookie token in `sessions`, check `expires_at > SYSTIMESTAMP` and the linked user's `status = 'active'`; attach `req.user = {id, role, ...}` or return `401`.
- Logout: delete the session row, clear the cookie.
- Sessions should have a reasonable TTL (e.g. 7 days) and be refreshed on activity, or expire hard — pick one and document it in the README.

### 7.5 Changing the security question (from Profile, while logged in)
Since users only set this once at signup, give every role a way to update it later (e.g. if their original answer becomes hard to remember, or they picked a weak one):
- Require the user's **current password** as re-authentication before allowing the change (same pattern as the change-password form) — this prevents someone with a hijacked, still-logged-in session from silently swapping in a security question of their own choosing.
- Same picker as signup: choose from the bank or write a custom question, plus a new answer.
- `PATCH /api/auth/security-question { currentPassword, securityQuestionId?, customSecurityQuestion?, newAnswer }`.

---

## 8. Feature Specification by Role

### 8.1 Student

| Page | Must include |
|---|---|
| **Dashboard** | Stat cards: available slots count, confirmed bookings count, counseling sessions count, unread notifications count. Upcoming presentation card (with "View token" button). Upcoming counseling session card. "Available slots near you" — 2 nearest open rooms with a "Book now" shortcut. |
| **Browse & Book** | Filters: course, teacher, department, room-number search. List of rooms as cards, each showing all slots as pills (`open` / `booked` / `sel`). Clicking an open slot opens the Booking modal. A room that is fully booked shows a "Join waitlist" button instead of pills. A room whose date has passed shows an "Expired" chip and is visually dimmed/non-interactive. **Business rule banner**: if the student already has an active (confirmed) booking for that course, show the duplicate-booking warning and block the booking action entirely (client warning is cosmetic — server must enforce, see §9.1). |
| **My Bookings** | List of the student's bookings (as leader) with status chip, "View token" and "Cancel" (only for `confirmed`, and only before the session date/time). |
| **Counseling** | Two tabs: "All threads" (grouped by thread, expandable session notes) and "Counseling history" (flat completed-session table). Read-only for students. |
| **History** | Table of all past bookings (`completed`/`expired`/`cancelled`), filterable. |
| **Feedback** | Pick a teacher (should be scoped to teachers the student has actually had a completed session/booking with — do not let them rate an unrelated teacher), 1–5 star rating, comment, submit. Shows aggregate teacher ratings below. |
| **Profile** | Locked fields (ID, batch, department, email) shown with a lock icon, editable only by admin. Unlocked: phone, avatar. Change-password form (current + new + confirm). **Change security question** form (current password required to authorize the change; pick from the bank or write a custom one, plus a new answer) — see §7.5. |

### 8.2 Teacher

| Page | Must include |
|---|---|
| **Dashboard** | Stat cards: sessions today, active rooms, students counseled, average rating. "Today's schedule" list with a "Mark complete" action on sessions whose time has passed. Room utilization bars (booked slots ÷ total slots per room). |
| **My Rooms** | Stat cards: total rooms, fully booked count, total slots today. Card per room showing slot chips, and actions: "View bookings", "Edit" (**disabled with an explanatory toast if the room already has any active bookings** — rooms with bookings are not editable, only archivable), "Delete" (soft delete → `rooms.status='archived'`, never a hard delete). |
| **Create Room** | Room number, course search-or-add (autocomplete against `courses`, case-insensitive duplicate check, inline "Add '{query}' as a new course" option — see §9.3), date, slot duration (15/20/30/custom, custom min 10 minutes), start time, end time, live conflict check ("No schedule conflicts" / warning if this teacher already has an overlapping room at that date+time range), live slot-count preview generated client-side using the same algorithm as the server (§9.4) so the preview always matches what will actually be created. |
| **Bookings** | Tabs: Upcoming / Completed / Cancelled / All, each with a live count. Table: student, room, type (Individual / Group N), topic, time, status, actions (Complete / Cancel / "View group" for group bookings). |
| **Schedule Calendar** | Month / Week / Day view toggle. Month = grid with a dot/label on days that have sessions. Week = 7-day mini-agenda. Day = hourly timeline + full data table below (room, teacher, course, code, date, start, end, duration, slot count, status). |
| **Counseling** | Left: create-session form (student picker scoped to that teacher's own students, title, topic category, note, date, time). Right: selected student's session history grouped by thread, with a "Follow-up needed" chip where relevant. |
| **Profile** | Locked (Teacher ID, department, designation, joined date) vs. editable (qualification, specialization, office room). Stats: rooms, bookings, students counseled, rating. Change-password form. Change security question form (see §7.5). |

### 8.3 Admin

| Page | Must include |
|---|---|
| **Dashboard** | Six stat cards (students, teachers, rooms, courses, bookings, active rooms). Recent bookings table with a link to the full Bookings page. |
| **Users** | Tabs: Students / Teachers, each with live counts. Search by name/ID, filter by department/batch. Table with Activate/Deactivate (soft delete — never hard-delete a user; deactivating must also **invalidate all of that user's active sessions**) and a "View" detail action. This is the only place locked student/teacher profile fields (ID, batch, department, email) can be edited. |
| **Courses** | Add/Edit/Delete course. Duplicate course names blocked **case-insensitively** with a clear inline error, not just a toast (the prototype's toast is a placeholder — build a real inline validation message). Table: code, name, department, active room count, total bookings, actions. Deleting a course that has active rooms should be blocked with an explanation, not silently allowed. |
| **Bookings** | Filters: status, teacher, course, date. Full table with token, student, teacher, room, course, date, status. Admin can cancel any booking. |
| **Reports** | Six report types (Room usage, Teacher activity, Student history, Course-wise, Daily, Monthly) — each should generate a downloadable **CSV** file (simplest correct implementation without extra libraries; do not silently fake it with a toast as the prototype does). |
| **Activity Log** | Two feeds: recent student-facing bookings activity, and admin actions — both sourced from `activity_log`, most-recent-first, paginated. |
| **Analytics** | Total bookings, active rooms, active students. Most-used rooms (bar), bookings-by-status breakdown, teacher feedback rating bars. |
| **Profile** | Basic info + change-password. Change security question form (see §7.5). |

---

## 9. Core Business Rules (must be enforced server-side, not just in the UI)

1. **One active booking per student per course.** A student cannot hold two `confirmed` bookings for the same `course_id` simultaneously. Enforce with a query check inside the booking transaction (or a unique index on `(student_id, course_id)` filtered to active bookings via a view/trigger, since 11g doesn't support Postgres-style partial unique indexes).
2. **Slot booking is atomic.** Booking must check the slot's `status='open'` **and** update it to `'booked'` **and** insert the `bookings` row **in a single DB transaction** to prevent two students booking the same slot in a race. Use `SELECT ... FOR UPDATE` on the slot row before checking/updating.
3. **Waitlist.** Joining a waitlist for a full room is allowed once per student per room (`uq_waitlist_room_student`). When a booking on that room is cancelled, the freed slot should be offered to the earliest waitlist entry first (at minimum: notify them; auto-booking on their behalf is optional/stretch).
4. **Course name uniqueness is case-insensitive.** Enforced by the function-based unique index in §5.1; the API must catch the resulting constraint violation and return a friendly error, not a raw Oracle error.
5. **Slot duration minimum is 10 minutes.** Reject room creation server-side if `slot_duration_min < 10`, even if the client somehow submits less.
6. **No teacher double-booking.** When creating a room, check the teacher doesn't already have another **active** room for an overlapping date/time window before allowing creation (the "conflict check" banner in the prototype must reflect a real server-side check, called live as the teacher edits the form, not a hardcoded "no conflicts" message).
7. **Rooms with active bookings cannot be edited**, only archived (soft-deleted). Archiving a room should cascade-cancel any still-open (unbooked) slots but must **not** delete historical booking records.
8. **Deleting = archiving, everywhere.** Rooms, courses, and user accounts are never hard-deleted — always a status flag flip, to preserve booking/audit history.
9. **Booking cancellation window.** A confirmed booking can only be cancelled by the student before the slot's start time; once the session date/time has passed without cancellation, a scheduled job (or a check on read) should transition it to `expired` if it was never marked `completed`.
10. **Locked profile fields.** Student ID/batch/department and Teacher ID/department/designation/joined-date are read-only to the owner and editable only through the Admin > Users flow.
11. **Group bookings.** The logged-in student who books is automatically the leader; leader + members together must not exceed a reasonable cap (define one, e.g. max 5 total — the prototype has no explicit cap, so pick a sensible default and document it in the README).
12. **Booking tokens** must be unique, human-shareable (e.g. `SH-` + 4 random base36 chars), generated server-side at booking confirmation, and shown with a QR code (generate real QR — e.g. render one client-side with a small, explicitly-approved QR library, or server-side; the prototype's QR icon is a placeholder and should not ship as-is).

### 9.4 Slot generation algorithm (must match the prototype exactly)

Given `startTime`, `endTime` (as `HH:MM`), and `duration` (minutes, min 10):

```
startMin = hours(start)*60 + minutes(start)
endMin   = hours(end)*60 + minutes(end)
slots = []
t = startMin
while t + duration <= endMin:
    slots.push({ start: fmt(t), end: fmt(t+duration) })
    t += duration
```//
`fmt(m)` = zero-padded `HH:MM`. This exact algorithm must run **both** client-side (for the live preview) and server-side (for the actual insert) so they can never disagree.

---

## 10. Booking Token & QR

- Token format: `SH-XXXX` where `XXXX` is 4 random uppercase base36 characters, regenerated on collision (unique constraint will catch it — retry insert).
- Token modal shows: room, course, teacher, date, time, type, status, and a QR encoding at minimum the token string (a scanner could later look it up via `/api/bookings/token/:token`).
- "Download token" should produce a real downloadable file (PDF or PNG), not just a toast.

---

## 11. Notifications

- Types observed in the prototype: booking confirmed, upcoming-session reminder, room-now-full.
- Store in `notifications` table; bell icon shows unread count; dropdown lists most recent N, "Mark all read" sets `is_read=1` for that user.
- Reminders (e.g. "starts in 1 hour") require a scheduled job (simple `setInterval` poller in `server/index.js` is acceptable for this project's scale — no need for a job queue).

---

## 12. API Endpoint Reference

All endpoints are JSON, under `/api`. Auth required unless marked public. Role required is shown in brackets.

### Auth (public)
```
GET    /api/security-questions                    -> active question bank, for the signup dropdown
POST   /api/auth/signup                            { role, ...fields, securityQuestionId? , customSecurityQuestion?, securityAnswer }
POST   /api/auth/signup/verify-otp                 { email, otp }        -- email verification only
POST   /api/auth/login                              { email, password, role }
POST   /api/auth/logout
POST   /api/auth/forgot-password/lookup             { email }             -> { question: string }  (generic even if email unknown, §7.3)
POST   /api/auth/forgot-password/verify              { email, answer }     -> { resetToken }  (rate/lockout limited, §7.3)
POST   /api/auth/reset-password                     { resetToken, newPassword, confirmPassword }
GET    /api/auth/me                                 -> current session's user summary
```

### Auth (authenticated — profile self-service)
```
PATCH  /api/auth/security-question   { currentPassword, securityQuestionId?, customSecurityQuestion?, newAnswer }
```

### Courses
```
GET    /api/courses?search=              [any authenticated role]
POST   /api/courses                      [admin]  { code, name, department }
PUT    /api/courses/:id                  [admin]
DELETE /api/courses/:id                  [admin]  (soft delete; blocked if active rooms exist)
```

### Rooms & Slots
```
GET    /api/rooms?course=&teacher=&department=&room=   [student: open rooms only; teacher: own rooms]
GET    /api/rooms/:id
POST   /api/rooms                         [teacher]  { roomNumber, courseId, date, slotDurationMin, startTime, endTime }
                                           -> runs conflict check + slot generation server-side
PUT    /api/rooms/:id                     [teacher, own room, only if no active bookings]
DELETE /api/rooms/:id                     [teacher, own room] (soft delete/archive)
GET    /api/rooms/:id/conflict-check?date=&start=&end=   [teacher] -> { conflict: boolean, details }
GET    /api/rooms/:id/slots
```

### Bookings
```
POST   /api/bookings                      [student]  { slotId, type, topic, members?: [{code,name}] }
GET    /api/bookings/mine                 [student]
GET    /api/bookings/token/:token         [owner or admin]
PATCH  /api/bookings/:id/cancel           [student:own | admin:any]
PATCH  /api/bookings/:id/complete         [teacher: own room's booking]
GET    /api/teacher/bookings?status=      [teacher]
GET    /api/admin/bookings?status=&teacher=&course=&date=  [admin]
```

### Waitlist
```
POST   /api/rooms/:id/waitlist            [student]
```

### Counseling
```
POST   /api/counseling/threads            [teacher]
GET    /api/counseling/threads?studentId= [teacher, admin, or the owning student]
POST   /api/counseling/sessions           [teacher]  { threadId, title, topicCategory, note, date, time, followUpNeeded }
GET    /api/counseling/sessions?threadId=
```

### Feedback
```
POST   /api/feedback                      [student]  { teacherId, rating, comment }
GET    /api/feedback/teacher/:teacherId   [any] -> aggregate + list
```

### Users (admin)
```
GET    /api/admin/users?role=&search=&department=&batch=
GET    /api/admin/users/:id
PATCH  /api/admin/users/:id/status        { status: 'active'|'deactivated' }  -> also kills their sessions
PATCH  /api/admin/users/:id               -> edit locked fields
```

### Reports & Analytics (admin)
```
GET    /api/admin/reports/:type/export    -> streams a CSV (types: room-usage, teacher-activity, student-history, course-wise, daily, monthly)
GET    /api/admin/analytics/summary
GET    /api/admin/activity-log?type=&page=
```

### Notifications
```
GET    /api/notifications
PATCH  /api/notifications/read-all
```

---

## 13. Frontend Structure (no framework)

### 13.1 Multi-page, not single-page
The prototype toggles `.screen` divs with `display:none/block` inside one giant HTML file. **Do not ship that pattern.** Build real, separate HTML files per page (see folder structure in §4) so that:
- The browser back/forward buttons and bookmarking work normally.
- Each page only loads the JS it actually needs.
- `auth-guard.js` (loaded on every non-auth page) calls `GET /api/auth/me` on load; if it 401s, redirect to `/auth/login.html`.

Shared chrome (sidebar, topbar, modals) should be small vanilla-JS modules (`shared/sidebar.js` etc.) that each page imports and calls to inject the nav/topbar HTML, so you're not copy-pasting the sidebar markup into 20 files by hand.

### 13.2 Minimal server router (Node core `http` only)

```js
// server/router.js — sketch
const routes = []; // { method, pattern, handler }
function add(method, pattern, handler) { routes.push({ method, pattern, handler }); }
function match(method, pathname) {
  for (const r of routes) {
    if (r.method !== method) continue;
    const m = matchPattern(r.pattern, pathname); // simple ':param' matcher, no regex library needed
    if (m) return { handler: r.handler, params: m };
  }
  return null;
}
module.exports = { add, match };
```
Wire this into `server/index.js`'s `http.createServer((req, res) => {...})` callback, parsing `req.url` with the core `url` module and JSON bodies by manually collecting `req.on('data'/'end')` chunks.

### 13.3 Tailwind config
Port the prototype's `tailwind.config.js` `extend.colors` (base, s1–s3, bord, bordlt, tx/tx2/tx3, accent/accent2, ok/warn/danger) and `fontFamily`/`boxShadow` tokens as-is — they're already a coherent, approved design system. Compile with the Tailwind CLI into `public/css/output.css`; reference that file (not the CDN script) from every page's `<head>`.

---

## 14. Security Requirements

- All SQL uses **bind variables** (`:1`, `:studentId`, etc.) — never string concatenation. This is non-negotiable with Oracle's `oracledb` driver and is your main SQL-injection defense.
- Passwords hashed with `crypto.scrypt` + a random per-user salt; never log or return password hashes.
- **Security-question answers** are hashed the same way as passwords (`crypto.scrypt`, normalized text — trim/collapse-whitespace/lowercase — before hashing) and are never stored or logged in plaintext, never returned by any API response, and never included in the admin Users view.
- **Forgot-password enumeration protection:** `POST /api/auth/forgot-password/lookup` must respond identically (shape and, ideally, timing) whether or not the email exists, so the endpoint can't be used to discover valid accounts.
- **Forgot-password brute-force protection:** enforce `reset_attempt_count` / `reset_locked_until` (§7.3) server-side on every verify attempt — this is the security-question flow's equivalent of OTP expiry, and without it a weak/guessable answer becomes trivially crackable.
- Session cookie: `httpOnly; Secure; SameSite=Lax`.
- Every mutating endpoint re-checks `req.user.role` server-side (§6) — the UI hiding a button is not access control.
- Rate-limit login and OTP endpoints (simple in-memory counter keyed by IP/email is sufficient for this project's scale) to blunt brute-force attempts.
- Validate and sanitize all free-text inputs (topic, notes, comments) before storing; escape on render (avoid `innerHTML` with unsanitized user content in the client JS — use `textContent` or a small escaping helper).
- CORS: since frontend and API share the same origin (Node serves both), you likely don't need CORS headers at all — keep it that way rather than opening it up unnecessarily.

---

## 15. Non-Functional Requirements

- **Error handling:** every API route returns a consistent JSON error shape, e.g. `{ error: { code, message } }`, with correct HTTP status codes (400 validation, 401 unauthenticated, 403 forbidden, 404 not found, 409 conflict, 500 server).
- **Logging:** log requests (method, path, status, duration) and unhandled errors to stdout/stderr at minimum; consider a simple rotating file log.
- **DB connection pooling:** one `oracledb` pool created at server startup, reused for all requests; always release connections back to the pool in a `finally` block.
- **Time zone:** decide and document one convention (recommend: store/operate in a single institutional time zone rather than UTC-converting, since this is a single-campus system) to avoid the classic date/slot off-by-one bugs.
- **Graceful shutdown:** close the Oracle pool on `SIGINT`/`SIGTERM`.

---

## 16. Suggested Build Phases

1. **Schema & seed data** — run §5 DDL, load `04_seed_data.sql` with data matching the prototype's demo users (Azizul Haque, Rahim Uddin, Prof. Shobon Ahmed, Mr. X, admin) so early frontend work has something to point at.
2. **Auth** — signup + OTP, login, forgot password, session middleware, role guard.
3. **Teacher: rooms + slot generation** — this unblocks student browsing.
4. **Student: browse & book** — including the atomic booking transaction and one-booking-per-course rule.
5. **Bookings management** (teacher + student cancel/complete) + tokens.
6. **Counseling** (teacher create, student/teacher view).
7. **Admin: users, courses, bookings oversight.**
8. **Feedback, notifications, activity log.**
9. **Admin reports & analytics.**
10. **Polish:** calendar views, waitlist auto-notify, CSV export, QR generation, empty/loading/error states on every page.

---

## 17. Acceptance Criteria Checklist

- [ ] All three roles can sign up (student/teacher), set a security question (from the bank or custom) and answer, verify via OTP, log in, and log out.
- [ ] Forgot-password flow (email → security question → correct answer → reset token → new password) works end-to-end and invalidates old sessions on success.
- [ ] Forgot-password lookup does not reveal whether an email exists (identical response shape either way).
- [ ] Repeated wrong security-answer attempts trigger the lockout (`reset_locked_until`) and are rejected until it expires.
- [ ] A reset token cannot be reused after a successful password reset, and cannot be used past its expiry.
- [ ] Security-question answers are never returned by any API response or visible in the admin Users view — only hashes exist at rest.
- [ ] Users can change their security question/answer from Profile, and doing so requires re-entering their current password.
- [ ] A teacher can create a room; generated slots exactly match the client-side preview.
- [ ] A student cannot book two active slots for the same course (server-enforced, tested with a direct API call bypassing the UI).
- [ ] Two simultaneous booking attempts on the same slot result in exactly one success (race condition test).
- [ ] Course name duplicate check is case-insensitive and surfaces a clear error.
- [ ] Deactivating a user immediately invalidates their active session (they get logged out on next request).
- [ ] Rooms/courses/users are never hard-deleted from the DB — only status-flipped.
- [ ] Every admin table (users, courses, bookings) supports its documented filters.
- [ ] Reports actually download real CSV files with correct data, not placeholder toasts.
- [ ] Every page enforces its role guard when accessed directly by URL while logged in as the wrong role (should redirect/403, not silently render).
- [ ] All SQL in the codebase uses bind variables — a quick grep for string-concatenated SQL should return nothing.

---

*End of build prompt. Anything not covered here should be flagged as a question rather than guessed.*
