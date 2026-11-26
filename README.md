# SlotHive 2.0

> University Presentation Scheduling, Deliverables & Academic Counselling Platform

SlotHive is an automated university presentation scheduling, project submission, and academic counselling management system developed as a final-year project. The system simplifies academic scheduling by allowing faculty to generate presentation rooms and slots, students to book slots individually or in teams, and administrators to oversee courses, rooms, and activity logs.

---

## Project Overview

SlotHive was built to solve the real-world scheduling conflicts, double-bookings, and manual coordination overhead common in universities during project defenses and presentation weeks. It provides:

- **Conflict-Free Scheduling:** Real-time prevention of physical room and teacher collisions.
- **Fair Slot Distribution:** FIFO waitlist management with automatic slot offers on cancellation.
- **Digital Passes & Verification:** Downloadable high-DPI passes with QR codes for fast attendance validation.
- **Submission & Rubric Grading:** Multi-version file uploads with file header validation, deadline enforcement, and structured rubric evaluation.
- **Confidential Academic Counselling:** One-on-one student advisory with strict privacy controls for session notes.
- **Tamper-Evident Audit Logging:** Cryptographic SHA-256 hash-chain ledger for accountability and verification.

---

## Features

### Student Panel
- Student registration and role-based login
- Browse active presentation sessions with real-time slot availability
- Book individual or group slots (with student ID verification for team members)
- FIFO waitlist queueing with provisional slot claim countdowns
- Downloadable PNG presentation pass with QR code and Student ID validation
- Deliverables upload supporting multiple files (PDF, DOCX, PPTX) and video links
- Version history tracking and revision submissions
- Personal chronological academic timeline
- Guidance counselling request and follow-up tracking

### Teacher Panel
- Create presentation rooms with customizable slot durations (15, 20, 30 min)
- Automatic discarded short slot warnings
- Real-time pre-flight conflict detection across rooms and schedules
- Fast presentation check-in via camera QR scanner or Student ID lookup
- Attendance management (Present, Late, Absent, Excused, No-Show)
- Multi-criteria assessment rubrics with draft and publish grading states
- Teacher-student 360° academic profile access based on active course relationships
- Weekly counselling availability rules, slot generation, and confidential session notes

### Administrator Panel
- Live statistics and operational summaries without data inflation
- University room catalog management with maintenance and blackout scheduling
- Student and faculty user directory with ID card verification review
- Course catalog and instructor assignment
- System settings configuration (file size limits, group caps, cancellation deadlines)
- Non-punitive faculty workload reports
- Cryptographic SHA-256 audit hash chain verification

---

## Tech Stack

| Layer | Technology |
| :--- | :--- |
| **Frontend** | Vanilla JavaScript (ES Modules), HTML5, CSS3 |
| **Styling** | Tailwind CSS (Utility-first), Tabler Icons |
| **Pass Generator** | Browser Canvas API (High-DPI 2x Retina PNG) |
| **Backend** | Node.js (Core `http` server, RESTful architecture) |
| **Database** | Oracle Database 11g / 19c (`oracledb` thick client) |
| **Security** | PBKDF2 Password Hashing, SHA-256 Cryptographic Hash Chain |

---

## Installation & Setup

### 1. Prerequisites
- **Node.js** (v18.x or v20.x recommended)
- **Oracle Database** (11g XE or 19c)
- **Oracle Instant Client** (required for `oracledb` thick mode on Oracle 11g)

### 2. Clone Repository & Install Dependencies
```bash
git clone https://github.com/your-username/SlotHive.git
cd SlotHive
npm install
```

### 3. Environment Configuration
Create a `.env` file in the project root:
```env
PORT=3000
DB_USER=slothive
DB_PASSWORD=your_password
DB_CONNECT_STRING=localhost:1521/XE
ORACLE_CLIENT_LIB_DIR=C:\oracle\instantclient
SESSION_SECRET=your_secure_random_session_secret
```

### 4. Database Setup
Execute the database schema scripts in order:
```bash
# Core schema setup
sqlplus slothive/your_password@localhost:1521/XE @db/01_tables.sql
sqlplus slothive/your_password@localhost:1521/XE @db/02_sequences_triggers.sql
sqlplus slothive/your_password@localhost:1521/XE @db/03_indexes.sql
sqlplus slothive/your_password@localhost:1521/XE @db/04_seed_data.sql
```

For subsequent schema updates, run the migration scripts:
```bash
node scripts/migrate-submissions.js
node scripts/migrate-10.js
node scripts/migrate-11.js
node scripts/migrate-12.js
node scripts/migrate-13.js
node scripts/migrate-14.js
node scripts/migrate-15.js
node scripts/migrate-17.js
node scripts/migrate-18.js
node scripts/migrate-19.js
node scripts/migrate-20.js
node scripts/migrate-21.js
node scripts/migrate-22.js
node scripts/migrate-23.js
node scripts/migrate-24.js
node scripts/migrate-25.js
node scripts/migrate-26.js
```

### 5. Reset to a Clean Database Slate (Optional)
To clear all test/demo data and start fresh with standard campus rooms and the master admin account:
```bash
node scripts/reset-clean-db.js
```

---

## Running the Application

Start the web server:
```bash
npm start
```
Or with auto-restart during development:
```bash
npm run dev
```

Open your browser and navigate to:
```
http://localhost:3000
```

### Default Master Admin Credentials
- **URL:** `http://localhost:3000/auth/login.html`
- **Role:** `Admin`
- **Email:** `admin@slothive.edu`
- **Password:** `Admin@123`

---

## Project Structure

```text
SlotHive/
├── db/                  # Oracle SQL tables, sequences, triggers, and migrations
├── docs/                # Database migrations documentation
├── public/              # Client-side static assets and web applications
│   ├── admin/           # Administrator dashboard and management pages
│   ├── auth/            # Login, registration, password recovery pages
│   ├── shared/          # Shared components (topbar, sidebar, API client, pass generator)
│   ├── student/         # Student portal (browse, bookings, passes, timeline, counseling)
│   ├── teacher/         # Faculty portal (rooms, check-in, submissions, rubrics, counseling)
│   └── uploads/         # Uploaded profile photos and ID cards
├── scripts/             # Database migration and utility maintenance scripts
├── server/              # Node.js server source code
│   ├── db/              # Oracle connection pool and transaction wrappers
│   ├── lib/             # Utilities (security, deadline, file validation, scheduler, audit log)
│   ├── middleware/      # Auth session, role-based access control, and static file serving
│   ├── routes/          # RESTful route controllers
│   ├── uploads/         # Server-side presentation deliverable uploads
│   └── index.js         # HTTP server entry point and lifecycle manager
├── .env.example
├── package.json
└── README.md
```

---

## License & Credits

Developed for academic defense and educational purposes as a Final Year Computer Science & Engineering (CSE) Capstone Project.
