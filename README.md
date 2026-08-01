# SlotHive

SlotHive is a small booking system for academic presentation slots. Teachers
open time slots in their rooms, students book them (alone or as a group), and
every successful booking gets a scannable QR token for check-in. It also
handles student counseling requests and feedback for teachers.

The app is a plain multi-page website — no frontend framework, no bundler.
The backend is plain Node.js using only the built-in `http` module, with
Oracle Database 11g behind it.

The full functional spec lives in
[`docs/SlotHive-Project-Prompt.md`](docs/SlotHive-Project-Prompt.md).

## Features

- **Room-based slot booking** — teachers create rooms, set weekly availability,
  and define slot lengths. Slots are generated automatically.
- **Individual and group bookings** — a student can book for themselves or
  bring classmates along (group size is capped).
- **Conflict checking** — overlapping bookings are rejected up front; the
  conflict check runs before any booking is saved.
- **Waitlist** — when a slot is full, students can join its waitlist.
- **QR tokens** — each booking produces a token with a scannable QR code that
  teachers can verify during check-in.
- **Counseling threads & sessions** — students open counseling requests,
  teachers schedule and log counseling sessions against them.
- **Feedback** — students rate their teachers after sessions.
- **Three roles** — admin, teacher, and student, each with their own dashboard.
  Admins manage users, courses, and teacher-course assignments, and can export
  CSV reports of bookings and analytics.
- **Self-service account recovery** — security questions and a password reset
  flow, no email server required.

## Tech stack

| Layer      | Choice |
|------------|--------|
| Frontend   | HTML, CSS, vanilla JavaScript, [Tailwind CSS](https://tailwindcss.com) (CDN), Tabler Icons |
| Backend    | Node.js, core `http` module (no Express), custom router |
| Database   | Oracle Database 11g |
| Driver     | `node-oracledb` in **Thick** mode |

Thick mode requires the Oracle Instant Client binaries on disk; 11g predates
what the default Thin driver supports.

## Requirements

- Node.js 18 or newer
- Oracle Database 11g — local or reachable over the network
- Oracle Instant Client (Basic package) — required for Thick mode

## Setup

### 1. Install dependencies

```bash
npm install
```

### 2. Configure the environment

```bash
cp .env.example .env
```

Then open `.env` and check the values:

- `DB_USER`, `DB_PASSWORD`, `DB_CONNECT_STRING` — your Oracle credentials and
  the connection string (e.g. `localhost:1521/XE`). Use the actual SID or
  service name for your instance.
- `ORACLE_CLIENT_LIB_DIR` — the folder containing your Instant Client files.
- `SESSION_SECRET` — a long random string used to sign session cookies. Change
  it if you plan to expose the app beyond localhost.
- `PORT` — default is `3000`.

### 3. Create the schema

Connect to Oracle as the `SLOTHIVE` user (or a user with rights to create
objects for it) and run the scripts in order:

```sql
@db/01_tables.sql
@db/02_sequences_triggers.sql
@db/03_indexes.sql
@db/04_seed_data.sql
@db/05_profile_uploads.sql
@db/06_teacher_courses.sql
@db/07_activity_log_type.sql
```

- `04_seed_data.sql` loads the course list and the security-question bank.
- `05_profile_uploads.sql` adds the columns used by profile photo and student
  ID card uploads. Without it those endpoints fail with an invalid-column
  error.
- `06_teacher_courses.sql` adds the table used for admin-managed
  teacher-course assignments.
- `07_activity_log_type.sql` adds the activity-type column the admin activity
  page groups entries by.

If you already have the database set up from an earlier run, apply only the
scripts (of `05`–`07`) you haven't run yet.

### 4. Seed demo accounts

User passwords are stored hashed, which plain SQL can't do easily, so demo
accounts are created with a script instead:

```bash
npm run seed:users
```

This creates one admin, one teacher, and two students, each with a security
question already set — so the forgot-password flow works out of the box.
The script skips emails that already exist.

## Running the app

```bash
npm start
```

Open `http://localhost:3000` — you'll be redirected to the login page.

## Demo accounts

| Role | Email | Password |
|---|---|---|
| Admin | `admin@slothive.edu` | `Admin@123` |
| Teacher | `shobon.ahmed@slothive.edu` | `Teacher@123` |
| Student | `azizul.haque@slothive.edu` | `Student@123` |
| Student | `rahim.uddin@slothive.edu` | `Student@123` |

## Security questions

The seeded question bank is:

- What is your date of birth?
- What is your favorite place?
- What is your favorite food?
- What is your student ID?
- What was the name of your first school?
- What is your favorite teacher's name?

Users can write a custom question at signup, or change their question and
answer later from their profile (re-entering their password is required).

## Project layout

```
db/          Oracle DDL — tables, sequences, triggers, indexes, seed data
server/      Node backend — routes, router, middleware, lib helpers
public/      Static frontend — one HTML file per page, shared modules in public/shared
scripts/     One-off scripts (demo user seeding)
docs/        Functional spec and related notes
```

## Things to know

- **Tailwind is loaded from the CDN** with an inline config, so the app has no
  build step. For production, compile the CSS once
  (`npx tailwindcss -i ./public/css/input.css -o ./public/css/output.css --minify`)
  and swap the CDN `<script>` tags for a stylesheet link in every page.
- **Signup has no email verification.** Accounts are created active
  immediately; there is no OTP or SMTP integration in this build.
- **Waitlists don't self-promote.** Joining a waitlist works, but when a slot
  frees up it simply becomes bookable again — the earliest waitlisted student
  is not moved in automatically.
- **The QR library is fetched from a CDN** the first time a booking token is
  opened, so pages that never show a token don't pay for it.
- **The visual design** uses the dark theme and purple accent from the
  approved prototype. The palette lives in `tailwind.config.js` and
  `public/shared/tailwind-config.js` — keep the two in sync when editing it.
# Slothive-2.0
