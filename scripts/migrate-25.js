const { loadEnv } = require('../server/lib/env');
loadEnv();

const { createPool, closePool, withConnection } = require('../server/db/pool');

async function runMigration() {
  await createPool();
  try {
    await withConnection(async (conn) => {
      console.log('--- Step 1: Create SESSION_NOTES table, sequence, and trigger ---');
      try {
        await conn.execute(`
          CREATE TABLE session_notes (
            note_id              NUMBER(10) PRIMARY KEY,
            session_id           NUMBER(10) NOT NULL REFERENCES counseling_sessions(session_id) ON DELETE CASCADE,
            problem              CLOB,
            summary              CLOB,
            observation          CLOB,
            advice               CLOB,
            recommended_actions  CLOB,
            additional           CLOB,
            visibility           VARCHAR2(10) DEFAULT 'private' NOT NULL CHECK (visibility IN ('private', 'shared')),
            author_id            NUMBER(10) NOT NULL REFERENCES teachers(teacher_id),
            created_at           TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
            updated_at           TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL
          )
        `);
        console.log('✓ Created SESSION_NOTES table.');
      } catch (e) {
        if (e.errorNum === 955) {
          console.log('  SESSION_NOTES table already exists.');
        } else {
          throw e;
        }
      }

      try {
        await conn.execute(`CREATE SEQUENCE seq_session_notes START WITH 1 INCREMENT BY 1 NOCACHE`);
        console.log('✓ Created seq_session_notes sequence.');
      } catch (e) {
        if (e.errorNum === 955) {
          console.log('  seq_session_notes sequence already exists.');
        } else {
          throw e;
        }
      }

      try {
        await conn.execute(`
          CREATE OR REPLACE TRIGGER trg_session_notes_bi
          BEFORE INSERT ON session_notes FOR EACH ROW
          BEGIN
            IF :NEW.note_id IS NULL THEN
              :NEW.note_id := seq_session_notes.NEXTVAL;
            END IF;
            IF :NEW.created_at IS NULL THEN
              :NEW.created_at := SYSTIMESTAMP;
            END IF;
            :NEW.updated_at := SYSTIMESTAMP;
          END;
        `);
        console.log('✓ Created trg_session_notes_bi trigger.');
      } catch (e) {
        console.warn('  Trigger creation warning:', e.message);
      }

      try {
        await conn.execute(`CREATE INDEX idx_sn_session_vis ON session_notes(session_id, visibility)`);
        console.log('✓ Created idx_sn_session_vis index.');
      } catch (e) {
        if (e.errorNum !== 955 && e.errorNum !== 1408) throw e;
      }

      console.log('--- Step 2: Create FOLLOW_UPS table, sequence, and trigger ---');
      try {
        await conn.execute(`
          CREATE TABLE follow_ups (
            followup_id   NUMBER(10) PRIMARY KEY,
            session_id    NUMBER(10) REFERENCES counseling_sessions(session_id) ON DELETE CASCADE,
            student_id    NUMBER(10) NOT NULL REFERENCES students(student_id),
            teacher_id    NUMBER(10) NOT NULL REFERENCES teachers(teacher_id),
            subject       VARCHAR2(255) NOT NULL,
            description   CLOB,
            due_date      DATE NOT NULL,
            priority      VARCHAR2(20) DEFAULT 'medium' NOT NULL CHECK (priority IN ('low', 'medium', 'high', 'urgent')),
            status        VARCHAR2(20) DEFAULT 'pending' NOT NULL CHECK (status IN ('pending', 'completed', 'cancelled')),
            resolved_at   TIMESTAMP,
            created_at    TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
            updated_at    TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL
          )
        `);
        console.log('✓ Created FOLLOW_UPS table.');
      } catch (e) {
        if (e.errorNum === 955) {
          console.log('  FOLLOW_UPS table already exists.');
        } else {
          throw e;
        }
      }

      try {
        await conn.execute(`CREATE SEQUENCE seq_follow_ups START WITH 1 INCREMENT BY 1 NOCACHE`);
        console.log('✓ Created seq_follow_ups sequence.');
      } catch (e) {
        if (e.errorNum === 955) {
          console.log('  seq_follow_ups sequence already exists.');
        } else {
          throw e;
        }
      }

      try {
        await conn.execute(`
          CREATE OR REPLACE TRIGGER trg_follow_ups_bi
          BEFORE INSERT ON follow_ups FOR EACH ROW
          BEGIN
            IF :NEW.followup_id IS NULL THEN
              :NEW.followup_id := seq_follow_ups.NEXTVAL;
            END IF;
            IF :NEW.created_at IS NULL THEN
              :NEW.created_at := SYSTIMESTAMP;
            END IF;
            :NEW.updated_at := SYSTIMESTAMP;
          END;
        `);
        console.log('✓ Created trg_follow_ups_bi trigger.');
      } catch (e) {
        console.warn('  Trigger creation warning:', e.message);
      }

      try {
        await conn.execute(`CREATE INDEX idx_fu_teacher_status ON follow_ups(teacher_id, status, due_date)`);
      } catch (e) {
        if (e.errorNum !== 955 && e.errorNum !== 1408) throw e;
      }
      try {
        await conn.execute(`CREATE INDEX idx_fu_student_status ON follow_ups(student_id, status, due_date)`);
      } catch (e) {
        if (e.errorNum !== 955 && e.errorNum !== 1408) throw e;
      }

      console.log('--- Step 3: Add 4 rating columns to FEEDBACK table ---');
      try {
        await conn.execute(`
          ALTER TABLE feedback ADD (
            rating_helpfulness  NUMBER(1) CHECK (rating_helpfulness BETWEEN 1 AND 5),
            rating_clarity      NUMBER(1) CHECK (rating_clarity BETWEEN 1 AND 5),
            rating_punctuality  NUMBER(1) CHECK (rating_punctuality BETWEEN 1 AND 5),
            rating_overall      NUMBER(1) CHECK (rating_overall BETWEEN 1 AND 5)
          )
        `);
        console.log('✓ Added 4 rating criteria columns to FEEDBACK table.');
      } catch (e) {
        if (e.errorNum === 1430) {
          console.log('  Feedback rating columns already exist.');
        } else {
          throw e;
        }
      }

      await conn.execute(`
        UPDATE feedback
           SET rating_helpfulness = rating,
               rating_clarity     = rating,
               rating_punctuality = rating,
               rating_overall     = rating
         WHERE rating_overall IS NULL AND rating IS NOT NULL
      `);

      console.log('--- Step 4: Backfill SESSION_NOTES from existing notes ---');
      await conn.execute(`
        INSERT INTO session_notes (session_id, summary, visibility, author_id, created_at)
        SELECT cs.session_id,
               cs.note,
               'shared',
               th.teacher_id,
               cs.created_at
          FROM counseling_sessions cs
          JOIN counseling_threads th ON th.thread_id = cs.thread_id
         WHERE cs.note IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM session_notes sn WHERE sn.session_id = cs.session_id AND sn.visibility = 'shared'
           )
      `);

      await conn.execute(`
        INSERT INTO session_notes (session_id, summary, visibility, author_id, created_at)
        SELECT cs.session_id,
               cs.private_note,
               'private',
               th.teacher_id,
               cs.created_at
          FROM counseling_sessions cs
          JOIN counseling_threads th ON th.thread_id = cs.thread_id
         WHERE cs.private_note IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM session_notes sn WHERE sn.session_id = cs.session_id AND sn.visibility = 'private'
           )
      `);

      console.log('--- Step 5: Backfill FOLLOW_UPS from existing follow-up flags ---');
      await conn.execute(`
        INSERT INTO follow_ups (session_id, student_id, teacher_id, subject, due_date, priority, status, created_at)
        SELECT cs.session_id,
               th.student_id,
               th.teacher_id,
               COALESCE(cs.subject, cs.title, 'Counselling Follow-up'),
               COALESCE(cs.follow_up_due_date, cs.session_date + 7, TRUNC(SYSDATE) + 7),
               'medium',
               CASE WHEN cs.status = 'completed' THEN 'completed' ELSE 'pending' END,
               cs.created_at
          FROM counseling_sessions cs
          JOIN counseling_threads th ON th.thread_id = cs.thread_id
         WHERE cs.follow_up_needed = 1
           AND NOT EXISTS (
             SELECT 1 FROM follow_ups fu WHERE fu.session_id = cs.session_id
           )
      `);

      await conn.commit();
      console.log('✓ Migration 25 applied successfully.');
    });
  } finally {
    await closePool();
  }
}

if (require.main === module) {
  runMigration().catch((err) => {
    console.error('Migration 25 failed:', err);
    process.exit(1);
  });
}

module.exports = { runMigration };
