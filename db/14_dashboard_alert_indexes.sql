-- 14_dashboard_alert_indexes.sql
-- Indexes for low-latency dashboard control center alert counters

-- 1. Index on students for pending verification queue
CREATE INDEX idx_students_verif ON students(verification_status, id_card_path);

-- 2. Index on rooms for maintenance mode filtering
CREATE INDEX idx_rooms_maint ON rooms(is_maintenance);

-- 3. Index on rooms for submission deadline countdowns
CREATE INDEX idx_rooms_deadline ON rooms(submission_deadline);

-- 4. Index on counseling_sessions for follow-up SLA oversight
CREATE INDEX idx_counseling_followup ON counseling_sessions(follow_up_needed, status, session_date);

-- 5. Index on users for locked account detection
CREATE INDEX idx_users_locked ON users(status, reset_attempt_count, reset_locked_until);

-- 6. Index on blackout_dates for active blackout date range queries
CREATE INDEX idx_blackout_dates ON blackout_dates(start_date, end_date);
