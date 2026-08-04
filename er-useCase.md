# SlotHive — ER Diagram & Use Case Diagram

---

## 1. Entity–Relationship (ER) Diagram

```mermaid
erDiagram
    USERS ||--o{ STUDENTS : "has"
    USERS ||--o{ TEACHERS : "has"
    USERS ||--o{ ADMINS : "has"

    TEACHERS ||--o{ ROOMS : "creates"
    ROOMS ||--o{ SLOTS : "generates"
    SLOTS ||--o{ BOOKINGS : "is booked in"
    BOOKINGS ||--o{ BOOKING_MEMBERS : "has"
    STUDENTS ||--o{ BOOKINGS : "makes"
    STUDENTS ||--o{ WAITLIST : "joins"
    ROOMS ||--o{ WAITLIST : "has"
    STUDENTS ||--o{ COUNSELING_THREADS : "participates"
    TEACHERS ||--o{ COUNSELING_THREADS : "leads"
    COUNSELING_THREADS ||--o{ COUNSELING_SESSIONS : "contains"
    STUDENTS ||--o{ FEEDBACK : "submits"
    TEACHERS ||--o{ FEEDBACK : "receives"
    USERS ||--o{ NOTIFICATIONS : "receives"
    USERS ||--o{ ACTIVITY_LOG : "generates"
    USERS ||--o{ SESSIONS : "has"
    USERS ||--o{ PASSWORD_RESET_TOKENS : "has"
    SECURITY_QUESTIONS ||--o{ USERS : "assigned to"
    USERS ||--o{ BOOKINGS : "leader of"

    USERS {
        number user_id PK
        string role
        string email UK
        string password_hash
        string full_name
        string phone
        string avatar_initials
        string status
        number is_verified
        string otp_code
        timestamp otp_expires_at
        number security_question_id FK
        string custom_security_question
        string security_answer_hash
        number reset_attempt_count
        timestamp reset_locked_until
        timestamp created_at
        timestamp updated_at
    }

    STUDENTS {
        number student_id PK
        string student_code UK
        string batch
        string department
    }

    TEACHERS {
        number teacher_id PK
        string teacher_code UK
        string department
        string designation
        string qualification
        string specialization
        string office_room
        date joined_date
    }

    COURSES {
        number course_id PK
        string course_code UK
        string course_name
        string department
        number is_deleted
        timestamp created_at
    }

    ROOMS {
        number room_id PK
        number teacher_id FK
        number course_id FK
        string room_number
        date session_date
        string start_time
        string end_time
        number slot_duration_min
        string status
        timestamp created_at
    }

    SLOTS {
        number slot_id PK
        number room_id FK
        string start_time
        string end_time
        string status
    }

    BOOKINGS {
        number booking_id PK
        number slot_id FK UK
        number student_id FK
        string booking_type
        string topic
        string token UK
        string status
        timestamp created_at
    }

    BOOKING_MEMBERS {
        number booking_id FK
        string student_code
        string student_name
    }

    WAITLIST {
        number waitlist_id PK
        number room_id FK
        number student_id FK
        timestamp created_at
    }

    COUNSELING_THREADS {
        number thread_id PK
        number student_id FK
        number teacher_id FK
        string title
        timestamp created_at
    }

    COUNSELING_SESSIONS {
        number session_id PK
        number thread_id FK
        string title
        string topic_category
        clob note
        date session_date
        string session_time
        string status
        number follow_up_needed
        timestamp created_at
    }

    FEEDBACK {
        number feedback_id PK
        number student_id FK
        number teacher_id FK
        number rating
        string comment
        timestamp created_at
    }

    NOTIFICATIONS {
        number notification_id PK
        number user_id FK
        string type
        string message
        number is_read
        timestamp created_at
    }

    ACTIVITY_LOG {
        number log_id PK
        number actor_user_id FK
        string action
        string entity_type
        number entity_id
        timestamp created_at
    }

    SESSIONS {
        string session_token PK
        number user_id FK
        timestamp created_at
        timestamp expires_at
    }

    PASSWORD_RESET_TOKENS {
        string reset_token PK
        number user_id FK
        timestamp created_at
        timestamp expires_at
        timestamp used_at
    }

    SECURITY_QUESTIONS {
        number question_id PK
        string question_text
        number is_active
    }
```

---

## 2. Use Case Diagram (Teacher Perspective)

```mermaid
useCaseDiagram
    actor Teacher as "👨‍🏫 Teacher"

    rectangle SlotHive {
        usecase "View Dashboard" as UC1
        usecase "Create Room" as UC2
        usecase "Edit Room" as UC3
        usecase "Archive Room" as UC4
        usecase "View My Rooms" as UC5
        usecase "View Room Bookings" as UC6
        usecase "Complete Booking" as UC7
        usecase "Cancel Booking" as UC8
        usecase "View Schedule Calendar" as UC9
        usecase "Log Counseling Session" as UC10
        usecase "View Counseling Notes" as UC11
        usecase "Create Counseling Thread" as UC12
        usecase "View Student Feedback" as UC13
        usecase "Manage Profile" as UC14
        usecase "Change Password" as UC15
        usecase "Change Security Question" as UC16
        usecase "View Notifications" as UC17
        usecase "Mark Notification Read" as UC18
    }

    Teacher --> UC1
    Teacher --> UC2
    Teacher --> UC3
    Teacher --> UC4
    Teacher --> UC5
    Teacher --> UC6
    Teacher --> UC7
    Teacher --> UC8
    Teacher --> UC9
    Teacher --> UC10
    Teacher --> UC11
    Teacher --> UC12
    Teacher --> UC13
    Teacher --> UC14
    Teacher --> UC15
    Teacher --> UC16
    Teacher --> UC17
    Teacher --> UC18

    UC2 ..> UC3 : <<extends>>
    UC2 ..> UC4 : <<extends>>
    UC5 ..> UC6 : <<includes>>
    UC6 ..> UC7 : <<includes>>
    UC6 ..> UC8 : <<includes>>
    UC10 ..> UC11 : <<includes>>
    UC12 ..> UC11 : <<includes>>
    UC14 ..> UC15 : <<includes>>
    UC14 ..> UC16 : <<includes>>
    UC17 ..> UC18 : <<includes>>
```

---

## 3. Use Case Descriptions (Teacher)

| ID | Use Case | Description | Primary Actor | Precondition | Postcondition |
|----|----------|-------------|---------------|--------------|---------------|
| UC1 | View Dashboard | Teacher sees stat cards (sessions today, active rooms, students counseled, avg rating), today's schedule, and room utilization bars. | Teacher | Teacher is logged in | Dashboard renders with live stats |
| UC2 | Create Room | Teacher fills in room number, course, date, slot duration, start/end time. System validates conflicts and generates slots automatically. | Teacher | Teacher is logged in; no overlapping active room exists | Room is created with generated slots |
| UC3 | Edit Room | Teacher modifies room details (room number, course, date, time). Only allowed if room has no active bookings. | Teacher | Room exists and has no active bookings | Room details are updated |
| UC4 | Archive Room | Teacher soft-deletes a room (sets status to `archived`). Open slots are cancelled; historical bookings are preserved. | Teacher | Room exists | Room status changed to archived |
| UC5 | View My Rooms | Teacher sees a list of all rooms they created with slot chips and action buttons. | Teacher | Teacher is logged in | Room list is displayed |
| UC6 | View Room Bookings | Teacher sees a table of all bookings for a specific room with student, type, topic, time, and status. | Teacher | Room exists and teacher owns it | Bookings table is rendered |
| UC7 | Complete Booking | Teacher marks a booking as completed after the session ends. | Teacher | Booking is in `confirmed` status and time has passed | Booking status changed to `completed` |
| UC8 | Cancel Booking | Teacher cancels a booking before the session starts. | Teacher | Booking is in `confirmed` status and time has not passed | Booking status changed to `cancelled`; slot freed |
| UC9 | View Schedule Calendar | Teacher views a monthly/weekly/daily calendar of their sessions. | Teacher | Teacher is logged in | Calendar renders with session dots/labels |
| UC10 | Log Counseling Session | Teacher creates a counseling session for a student with title, topic category, note, date, time, and follow-up flag. | Teacher | Teacher is logged in; student is their own | Counseling session is recorded |
| UC11 | View Counseling Notes | Teacher views session history for a student grouped by thread, with follow-up indicators. | Teacher | Teacher has counseling threads with the student | Notes are displayed read-only |
| UC12 | Create Counseling Thread | Teacher starts a new counseling thread with a student, giving it a title. | Teacher | Teacher is logged in | Thread is created and linked to student |
| UC13 | View Student Feedback | Teacher sees aggregate ratings and individual feedback comments from students they have counseled. | Teacher | Teacher has received feedback | Feedback summary is displayed |
| UC14 | Manage Profile | Teacher views and edits editable fields (qualification, specialization, office room). Locked fields are read-only. | Teacher | Teacher is logged in | Profile is updated |
| UC15 | Change Password | Teacher enters current password and a new password to update their credentials. | Teacher | Teacher is logged in | Password hash is updated |
| UC16 | Change Security Question | Teacher selects a new security question from the bank or writes a custom one, and sets a new answer. Requires current password re-authentication. | Teacher | Teacher is logged in | Security question and answer hash are updated |
| UC17 | View Notifications | Teacher sees a list of notifications (booking confirmed, reminders, room full) with unread count. | Teacher | Teacher is logged in | Notification dropdown is rendered |
| UC18 | Mark Notification Read | Teacher marks notifications as read, clearing the unread count. | Teacher | Teacher has unread notifications | `is_read` set to 1 for selected notifications |

---

## 4. ER Diagram Notes

- **Relationships** follow the Oracle 11g schema defined in `docs/SlotHive-Project-Specification.md` §5.
- **PK** = Primary Key; **FK** = Foreign Key; **UK** = Unique Key.
- `STUDENTS.student_id` and `TEACHERS.teacher_id` are also `USERS.user_id` (1:1 inheritance).
- `BOOKINGS.slot_id` has a unique constraint — a slot can only have one active booking.
- `WAITLIST` enforces one entry per student per room (`uq_waitlist_room_student`).
- `FEEDBACK` is one rating per student–teacher pair.
- Soft deletes are used everywhere (`status` flag) — no hard deletes.

---

## 5. Use Case Diagram Notes

- The **Teacher** actor is the primary user of the teacher-facing dashboard.
- `<<includes>>` denotes mandatory behavior that always occurs with the base use case.
- `<<extends>>` denotes optional behavior that may be triggered under certain conditions.
- All use cases are enforced **server-side** per the permissions matrix in §6 of the specification.
- The teacher cannot browse/book slots (that is the Student role) and cannot manage users or courses (that is the Admin role).
