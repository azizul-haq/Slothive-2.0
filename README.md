🐝 SlotHive

SlotHive is a university presentation room booking and counselling management system developed as a final-year project. The system simplifies presentation scheduling by allowing teachers to create presentation rooms and students to book available time slots. It also includes counselling management, QR-based booking tokens, feedback collection, and role-based dashboards for Students, Teachers, and Administrators.

---

📖 Project Overview

SlotHive was built to reduce the manual process of managing presentation schedules in universities. The system provides a centralized platform where teachers can create presentation rooms and time slots, students can book available slots individually or as a group, and administrators can manage users, courses, and system activities.

The application follows a role-based architecture with separate dashboards for Students, Teachers, and Admins while using Oracle Database 11g for data storage and Node.js for backend services.

---

✨ Features

👨‍🎓 Student Panel
- Student registration and login
- Browse available presentation rooms
- Book individual or group presentation slots
- QR Code booking token
- Booking history
- Teacher feedback and ratings
- Counselling requests
- Profile management
- Profile photo upload
- Student ID card upload
- Notification support

👨‍🏫 Teacher Panel
- Teacher login
- Create presentation rooms
- Automatic slot generation
- Booking management
- Counselling session management
- Student feedback overview
- Profile management
- Profile photo upload
- Notifications

👨‍💼 Admin Panel
- Dashboard overview
- Student management
- Teacher management
- Course management
- Teacher-course assignment
- Room management
- Booking monitoring
- Activity logs
- Notifications
- System analytics

---

🛠 Tech Stack

| Layer | Technology |
|--------|------------|
| Frontend | HTML5, CSS3, JavaScript |
| UI Framework | Tailwind CSS |
| Backend | Node.js (HTTP Module) |
| Database | Oracle Database 11g |
| Database Driver | node-oracledb (Thick Mode) |
| Icons | Tabler Icons |

---

⚙️ Installation

Clone the repository

```bash
git clone https://github.com/your-username/SlotHive.git
cd SlotHive
```

Install dependencies

```bash
npm install
```

Configure environment variables

Create a `.env` file using `.env.example`.

Example:

```env
PORT=3000

DB_USER=your_database_user
DB_PASSWORD=your_database_password
DB_CONNECT_STRING=localhost:1521/XE

ORACLE_CLIENT_LIB_DIR=C:\oracle\instantclient

SESSION_SECRET=your_secure_random_secret
```

Start the application

```bash
npm start
```

Open your browser:

```
http://localhost:3000
```

---

🗄 Database Setup

Run the SQL scripts in the following order:

```sql
@db/01_tables.sql
@db/02_sequences_triggers.sql
@db/03_indexes.sql
@db/04_seed_data.sql
@db/05_profile_uploads.sql
@db/06_teacher_courses.sql
@db/07_activity_log_type.sql
```

After completing the database setup, start the application and create your Admin, Teacher, and Student accounts through the registration page or use the provided setup scripts if available.

---

📁 Project Structure

```text
SlotHive/
│
├── db/
│   ├── SQL scripts
│   ├── Tables
│   ├── Sequences
│   └── Triggers
│
├── docs/
│   └── Project documentation
│
├── public/
│   ├── admin/
│   ├── student/
│   ├── teacher/
│   ├── assets/
│   ├── css/
│   ├── js/
│   └── shared/
│
├── scripts/
│   └── Utility scripts
│
├── server/
│   ├── db/
│   ├── middleware/
│   ├── routes/
│   ├── uploads/
│   └── index.js
│
├── .env.example
├── package.json
└── README.md
```

---

 pages are:

- Home Page
- Login
- Registration
- Student Dashboard
- Teacher Dashboard
- Admin Dashboard
- Room Booking
- Booking Management
- Counselling
- QR Code Token
- Profile Page
- Activity Log

---

📄 License

This project was developed for educational and academic purposes as a university IDP-1 project.

---

👨‍💻 Author

Md. Azizul Haque

Bachelor of Science in Computer Science & Engineering (CSE)

University of Scholars (IUS)

Project: SlotHive – University Presentation Room Booking & Counselling Management System