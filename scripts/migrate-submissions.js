const { loadEnv } = require('../server/lib/env');
const { createPool, closePool, withConnection } = require('../server/db/pool');

loadEnv();

async function run() {
  await createPool();
  try {
    await withConnection(async (conn) => {
      console.log('Running presentation submissions migration...');

      // 1. Add column to rooms
      try {
        await conn.execute(`ALTER TABLE rooms ADD (submission_deadline TIMESTAMP)`);
        console.log('Added submission_deadline column to rooms.');
      } catch (err) {
        if (err.message && err.message.includes('ORA-01430')) {
          console.log('Column submission_deadline already exists.');
        } else {
          console.warn('Warning adding submission_deadline:', err.message);
        }
      }

      // 2. Create presentation_submissions table
      try {
        await conn.execute(`
          CREATE TABLE presentation_submissions (
            submission_id     NUMBER(10)    NOT NULL,
            booking_id        NUMBER(10)    NOT NULL,
            submitted_by      NUMBER(10)    NOT NULL,
            video_link        VARCHAR2(500),
            notes             VARCHAR2(4000),
            is_draft          NUMBER(1)     DEFAULT 0 NOT NULL,
            submitted_at      TIMESTAMP,
            updated_at        TIMESTAMP,
            created_at        TIMESTAMP     DEFAULT SYSTIMESTAMP NOT NULL,
            CONSTRAINT pk_submissions PRIMARY KEY (submission_id),
            CONSTRAINT uq_submissions_booking UNIQUE (booking_id),
            CONSTRAINT fk_submissions_booking FOREIGN KEY (booking_id) REFERENCES bookings(booking_id) ON DELETE CASCADE,
            CONSTRAINT fk_submissions_user FOREIGN KEY (submitted_by) REFERENCES users(user_id)
          )
        `);
        console.log('Created presentation_submissions table.');
      } catch (err) {
        if (err.message && err.message.includes('ORA-00955')) {
          console.log('Table presentation_submissions already exists.');
        } else throw err;
      }

      // 3. Sequence seq_submissions
      try {
        await conn.execute(`CREATE SEQUENCE seq_submissions START WITH 1 INCREMENT BY 1`);
        console.log('Created sequence seq_submissions.');
      } catch (err) {
        if (err.message && err.message.includes('ORA-00955')) {
          console.log('Sequence seq_submissions already exists.');
        } else throw err;
      }

      // 4. Trigger trg_submissions_bi
      try {
        await conn.execute(`
          CREATE OR REPLACE TRIGGER trg_submissions_bi
          BEFORE INSERT ON presentation_submissions FOR EACH ROW
          WHEN (NEW.submission_id IS NULL)
          BEGIN
            :NEW.submission_id := seq_submissions.NEXTVAL;
          END;
        `);
        console.log('Created trigger trg_submissions_bi.');
      } catch (err) {
        console.warn('Error creating trg_submissions_bi:', err.message);
      }

      // 5. Create submission_files table
      try {
        await conn.execute(`
          CREATE TABLE submission_files (
            file_id           NUMBER(10)    NOT NULL,
            submission_id     NUMBER(10)    NOT NULL,
            original_name     VARCHAR2(255) NOT NULL,
            stored_name       VARCHAR2(255) NOT NULL,
            file_size         NUMBER(12)    NOT NULL,
            mime_type         VARCHAR2(100) NOT NULL,
            uploaded_at       TIMESTAMP     DEFAULT SYSTIMESTAMP NOT NULL,
            CONSTRAINT pk_submission_files PRIMARY KEY (file_id),
            CONSTRAINT fk_sub_files_sub FOREIGN KEY (submission_id) REFERENCES presentation_submissions(submission_id) ON DELETE CASCADE
          )
        `);
        console.log('Created submission_files table.');
      } catch (err) {
        if (err.message && err.message.includes('ORA-00955')) {
          console.log('Table submission_files already exists.');
        } else throw err;
      }

      // 6. Sequence seq_submission_files
      try {
        await conn.execute(`CREATE SEQUENCE seq_submission_files START WITH 1 INCREMENT BY 1`);
        console.log('Created sequence seq_submission_files.');
      } catch (err) {
        if (err.message && err.message.includes('ORA-00955')) {
          console.log('Sequence seq_submission_files already exists.');
        } else throw err;
      }

      // 7. Trigger trg_submission_files_bi
      try {
        await conn.execute(`
          CREATE OR REPLACE TRIGGER trg_submission_files_bi
          BEFORE INSERT ON submission_files FOR EACH ROW
          WHEN (NEW.file_id IS NULL)
          BEGIN
            :NEW.file_id := seq_submission_files.NEXTVAL;
          END;
        `);
        console.log('Created trigger trg_submission_files_bi.');
      } catch (err) {
        console.warn('Error creating trg_submission_files_bi:', err.message);
      }

      // 8. Indexes
      try {
        await conn.execute(`CREATE INDEX idx_sub_booking ON presentation_submissions(booking_id)`);
      } catch (err) {
        if (!err.message.includes('ORA-00955') && !err.message.includes('ORA-01408')) console.warn(err.message);
      }
      try {
        await conn.execute(`CREATE INDEX idx_sub_files_sub ON submission_files(submission_id)`);
      } catch (err) {
        if (!err.message.includes('ORA-00955') && !err.message.includes('ORA-01408')) console.warn(err.message);
      }

      // 9. Backfill existing rooms
      const updated = await conn.execute(`
        UPDATE rooms
           SET submission_deadline = CAST(session_date + 3 AS TIMESTAMP)
         WHERE submission_deadline IS NULL
      `);
      console.log(`Backfilled ${updated.rowsAffected} rooms with default deadline.`);
      await conn.commit();
      console.log('Migration completed successfully!');
    });
  } catch (err) {
    console.error('Migration failed:', err);
  } finally {
    await closePool();
  }
}

run();
