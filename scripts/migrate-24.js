const { loadEnv } = require('../server/lib/env');
loadEnv();

const { createPool, closePool, withConnection } = require('../server/db/pool');

async function runMigration() {
  await createPool();
  try {
    await withConnection(async (conn) => {
      console.log('--- Step 1: Duplicate check on active counseling slots ---');
      const dupeCheck = await conn.execute(`
        SELECT th.teacher_id, cs.session_date, cs.session_time, count(*) as cnt
          FROM counseling_sessions cs
          JOIN counseling_threads th ON th.thread_id = cs.thread_id
         WHERE cs.status NOT IN ('cancelled', 'declined')
         GROUP BY th.teacher_id, cs.session_date, cs.session_time
        HAVING count(*) > 1
      `);
      if (dupeCheck.rows.length > 0) {
        console.error('ERROR: Found active duplicate counseling sessions:', dupeCheck.rows);
        throw new Error('Duplicate active counseling sessions found. Resolve before creating unique index.');
      }
      console.log('✓ Zero duplicate active counseling slots found.');

      console.log('--- Step 2: Add teacher_id to counseling_sessions ---');
      try {
        await conn.execute(`ALTER TABLE counseling_sessions ADD (teacher_id NUMBER(10))`);
        console.log('✓ Added teacher_id column to counseling_sessions.');
      } catch (e) {
        if (e.errorNum === 1430) {
          console.log('teacher_id column already exists in counseling_sessions.');
        } else {
          console.error('Note on teacher_id:', e.message);
        }
      }

      await conn.execute(`
        UPDATE counseling_sessions cs
           SET teacher_id = (SELECT th.teacher_id FROM counseling_threads th WHERE th.thread_id = cs.thread_id)
         WHERE teacher_id IS NULL
      `);
      await conn.commit();
      console.log('✓ Backfilled teacher_id from counseling_threads.');

      try {
        await conn.execute(`ALTER TABLE counseling_sessions MODIFY (teacher_id NOT NULL)`);
        console.log('✓ Modified teacher_id to NOT NULL.');
      } catch (e) {
        console.log('Note on teacher_id NOT NULL:', e.message);
      }

      try {
        await conn.execute(`ALTER TABLE counseling_sessions ADD CONSTRAINT fk_cs_teacher FOREIGN KEY (teacher_id) REFERENCES teachers(teacher_id)`);
        console.log('✓ Added fk_cs_teacher constraint.');
      } catch (e) {
        if (e.errorNum === 2275) {
          console.log('fk_cs_teacher constraint already exists.');
        } else {
          console.log('Note on fk_cs_teacher:', e.message);
        }
      }

      console.log('--- Step 3: Add subject, reason, requested_at, appointment_date, start_time, category ---');
      try {
        await conn.execute(`
          ALTER TABLE counseling_sessions ADD (
            subject           VARCHAR2(250),
            reason            VARCHAR2(1000),
            requested_at      TIMESTAMP DEFAULT SYSTIMESTAMP,
            appointment_date  DATE,
            start_time        VARCHAR2(5),
            category          VARCHAR2(50)
          )
        `);
        console.log('✓ Added new columns to counseling_sessions.');
      } catch (e) {
        if (e.errorNum === 1430) {
          console.log('Columns already exist in counseling_sessions.');
        } else {
          console.log('Note on columns:', e.message);
        }
      }

      await conn.execute(`
        UPDATE counseling_sessions
           SET subject = NVL(subject, title),
               reason = NVL(reason, note),
               requested_at = NVL(requested_at, created_at),
               appointment_date = NVL(appointment_date, session_date),
               start_time = NVL(start_time, session_time),
               category = NVL(category, topic_category)
         WHERE subject IS NULL OR requested_at IS NULL OR appointment_date IS NULL
      `);
      await conn.commit();
      console.log('✓ Backfilled subject, reason, requested_at, appointment_date, start_time, category.');

      console.log('--- Step 4: Standardize categories to 7 fixed values ---');
      await conn.execute(`
        UPDATE counseling_sessions SET topic_category = 'Academic', category = 'Academic' WHERE topic_category = 'Academic Guidance'
      `);
      await conn.execute(`
        UPDATE counseling_sessions SET topic_category = 'Career guidance', category = 'Career guidance' WHERE topic_category = 'Career'
      `);
      await conn.commit();
      console.log('✓ Normalized historical categories.');

      // Recreate check constraint
      const constraints = await conn.execute(`
        SELECT constraint_name, search_condition 
          FROM user_constraints 
         WHERE table_name = 'COUNSELING_SESSIONS' 
           AND constraint_type = 'C'
      `);
      for (const c of constraints.rows) {
        const cond = c.SEARCH_CONDITION;
        if (cond && (cond.includes('topic_category IN') || c.CONSTRAINT_NAME === 'CHK_CS_CATEGORY')) {
          try {
            await conn.execute(`ALTER TABLE counseling_sessions DROP CONSTRAINT ${c.CONSTRAINT_NAME}`);
            console.log(`✓ Dropped old constraint ${c.CONSTRAINT_NAME}`);
          } catch (err) {
            console.log(`Note dropping constraint ${c.CONSTRAINT_NAME}:`, err.message);
          }
        }
      }

      try {
        await conn.execute(`
          ALTER TABLE counseling_sessions ADD CONSTRAINT chk_cs_category
          CHECK (topic_category IN ('Academic', 'Career guidance', 'Project', 'Assignment', 'Personal', 'General', 'Disciplinary'))
        `);
        console.log('✓ Added chk_cs_category CHECK constraint.');
      } catch (e) {
        if (e.errorNum === 2264) {
          console.log('chk_cs_category constraint already exists.');
        } else {
          console.error('Note on chk_cs_category:', e.message);
        }
      }

      console.log('--- Step 5: Function-based Unique Index on active slots ---');
      try {
        await conn.execute(`DROP INDEX uq_active_counsel_slot`);
        console.log('✓ Dropped old uq_active_counsel_slot index if existed.');
      } catch (e) {
        // Ignore if does not exist
      }

      await conn.execute(`
        CREATE UNIQUE INDEX uq_active_counsel_slot ON counseling_sessions (
          CASE WHEN status NOT IN ('cancelled', 'declined') THEN teacher_id END,
          CASE WHEN status NOT IN ('cancelled', 'declined') THEN session_date END,
          CASE WHEN status NOT IN ('cancelled', 'declined') THEN session_time END
        )
      `);
      console.log('✓ Created function-based unique index uq_active_counsel_slot.');

      console.log('--- Step 5.1: Create/Update BEFORE INSERT trigger on counseling_sessions ---');
      await conn.execute(`
        CREATE OR REPLACE TRIGGER trg_sessions_bi
        BEFORE INSERT ON counseling_sessions FOR EACH ROW
        BEGIN
          IF :NEW.session_id IS NULL THEN
            :NEW.session_id := seq_sessions.NEXTVAL;
          END IF;
          IF :NEW.teacher_id IS NULL AND :NEW.thread_id IS NOT NULL THEN
            BEGIN
              SELECT teacher_id INTO :NEW.teacher_id FROM counseling_threads WHERE thread_id = :NEW.thread_id;
            EXCEPTION
              WHEN NO_DATA_FOUND THEN NULL;
            END;
          END IF;
          IF LOWER(:NEW.topic_category) = 'academic' OR LOWER(:NEW.topic_category) = 'academic guidance' THEN
            :NEW.topic_category := 'Academic';
          ELSIF LOWER(:NEW.topic_category) = 'career' OR LOWER(:NEW.topic_category) = 'career guidance' THEN
            :NEW.topic_category := 'Career guidance';
          ELSIF LOWER(:NEW.topic_category) = 'project' THEN
            :NEW.topic_category := 'Project';
          ELSIF LOWER(:NEW.topic_category) = 'assignment' THEN
            :NEW.topic_category := 'Assignment';
          ELSIF LOWER(:NEW.topic_category) = 'personal' THEN
            :NEW.topic_category := 'Personal';
          ELSIF LOWER(:NEW.topic_category) = 'general' THEN
            :NEW.topic_category := 'General';
          ELSIF LOWER(:NEW.topic_category) = 'disciplinary' THEN
            :NEW.topic_category := 'Disciplinary';
          END IF;
          IF :NEW.appointment_date IS NULL THEN
            :NEW.appointment_date := :NEW.session_date;
          END IF;
          IF :NEW.start_time IS NULL THEN
            :NEW.start_time := :NEW.session_time;
          END IF;
          IF :NEW.subject IS NULL THEN
            :NEW.subject := :NEW.title;
          END IF;
          IF :NEW.reason IS NULL THEN
            :NEW.reason := :NEW.note;
          END IF;
          IF :NEW.category IS NULL THEN
            :NEW.category := :NEW.topic_category;
          END IF;
          IF :NEW.requested_at IS NULL THEN
            :NEW.requested_at := SYSTIMESTAMP;
          END IF;
        END;
      `);
      console.log('✓ Created/Updated trg_sessions_bi trigger.');

      console.log('--- Step 6: Extend counseling_availability with column aliases ---');
      try {
        await conn.execute(`
          ALTER TABLE counseling_availability ADD (
            weekday        VARCHAR2(15),
            slot_minutes   NUMBER(3),
            break_minutes  NUMBER(3),
            max_daily      NUMBER(2)
          )
        `);
        console.log('✓ Added column aliases to counseling_availability.');
      } catch (e) {
        if (e.errorNum === 1430) {
          console.log('Columns already exist in counseling_availability.');
        } else {
          console.log('Note on counseling_availability columns:', e.message);
        }
      }

      await conn.execute(`
        UPDATE counseling_availability
           SET weekday = NVL(weekday, day_of_week),
               slot_minutes = NVL(slot_minutes, slot_duration_min),
               max_daily = NVL(max_daily, max_daily_sessions)
      `);
      await conn.commit();
      console.log('✓ Backfilled counseling_availability column aliases.');

      console.log('--- Step 7: Create compatibility views (optional) ---');
      try {
        await conn.execute(`CREATE OR REPLACE VIEW counselling_availability AS SELECT * FROM counseling_availability`);
        await conn.execute(`CREATE OR REPLACE VIEW counselling_unavailable_dates AS SELECT * FROM counseling_unavailable_dates`);
        await conn.execute(`CREATE OR REPLACE VIEW appointments AS SELECT * FROM counseling_sessions`);
        console.log('✓ Created compatibility views (counselling_availability, counselling_unavailable_dates, appointments).');
      } catch (e) {
        console.log('Note: Views skipped due to privileges (tables used directly):', e.message);
      }

      await conn.commit();
      console.log('Migration 24 completed successfully.');
    });
  } catch (err) {
    console.error('Migration failed:', err);
    process.exit(1);
  } finally {
    await closePool();
  }
}

runMigration();
