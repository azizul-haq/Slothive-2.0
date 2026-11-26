// scripts/migrate-26.js
// Migration runner for Migration 26: Submission Versions, Header Statuses, and Default Rubrics (Task S8)

const { loadEnv } = require('../server/lib/env');
loadEnv();

const { createPool, closePool, withConnection, oracledb } = require('../server/db/pool');

async function runMigration() {
  await createPool();
  try {
    await withConnection(async (conn) => {
      console.log('--- Step 1: Extend presentation_submissions ---');
      try {
        await conn.execute(`
          ALTER TABLE presentation_submissions ADD (
            status                VARCHAR2(30) DEFAULT 'submitted',
            revision_instructions CLOB,
            feedback_strengths    CLOB,
            feedback_weaknesses   CLOB,
            feedback_improvements CLOB,
            feedback_corrections  CLOB,
            feedback_comments     CLOB
          )
        `);
        console.log('✓ Added status and feedback columns to presentation_submissions.');
      } catch (e) {
        if (e.errorNum === 1430) {
          console.log('• Columns already exist on presentation_submissions, skipping.');
        } else {
          throw e;
        }
      }

      try {
        await conn.execute(`
          ALTER TABLE presentation_submissions ADD CONSTRAINT chk_sub_header_status CHECK (
            status IN ('not_submitted', 'submitted', 'under_review', 'revision_required', 'resubmitted', 'reviewed', 'completed')
          )
        `);
        console.log('✓ Added chk_sub_header_status check constraint.');
      } catch (e) {
        if (e.errorNum === 2264 || e.errorNum === 2261) {
          console.log('• Constraint chk_sub_header_status already exists.');
        } else {
          console.warn('Constraint warning:', e.message);
        }
      }

      await conn.execute(`
        UPDATE presentation_submissions
           SET status = CASE
             WHEN is_draft = 1 THEN 'not_submitted'
             WHEN marks_status = 'published' THEN 'reviewed'
             WHEN submitted_at IS NOT NULL THEN 'submitted'
             ELSE 'not_submitted'
           END
         WHERE status IS NULL OR status = 'submitted'
      `);
      console.log('✓ Backfilled presentation_submissions status.');

      console.log('--- Step 2: Extend submission_versions ---');
      try {
        await conn.execute(`
          ALTER TABLE submission_versions ADD (
            submission_id NUMBER(10) REFERENCES presentation_submissions(submission_id) ON DELETE CASCADE,
            version_no    NUMBER(3)
          )
        `);
        console.log('✓ Added submission_id and version_no to submission_versions.');
      } catch (e) {
        if (e.errorNum === 1430) {
          console.log('• Columns already exist on submission_versions.');
        } else {
          throw e;
        }
      }

      await conn.execute(`
        UPDATE submission_versions sv
           SET sv.submission_id = (SELECT ps.submission_id FROM presentation_submissions ps WHERE ps.booking_id = sv.booking_id),
               sv.version_no = sv.version_number
         WHERE sv.submission_id IS NULL OR sv.version_no IS NULL
      `);
      console.log('✓ Backfilled submission_versions metadata.');

      console.log('--- Step 3: Migrate existing submissions into version 1 without losing files ---');
      const unmigrated = await conn.execute(`
        SELECT ps.submission_id, ps.booking_id, ps.submitted_by, ps.video_link, ps.notes,
               ps.is_draft, ps.submitted_at, ps.created_at, rm.submission_deadline
          FROM presentation_submissions ps
          JOIN bookings b ON b.booking_id = ps.booking_id
          JOIN slots s ON s.slot_id = b.slot_id
          JOIN rooms rm ON rm.room_id = s.room_id
         WHERE NOT EXISTS (SELECT 1 FROM submission_versions sv WHERE sv.booking_id = ps.booking_id)
      `);

      for (const r of unmigrated.rows) {
        const vRes = await conn.execute(
          `SELECT seq_sub_versions.NEXTVAL AS vid FROM dual`
        );
        const verId = vRes.rows[0].VID;
        const isLate = (r.SUBMITTED_AT && r.SUBMISSION_DEADLINE && new Date(r.SUBMITTED_AT).getTime() > new Date(r.SUBMISSION_DEADLINE).getTime()) ? 1 : 0;

        await conn.execute(
          `INSERT INTO submission_versions (
             version_id, booking_id, submission_id, version_number, version_no,
             submitted_by, video_link, notes, is_draft, is_late, submitted_at
           ) VALUES (
             :vid, :bid, :sid, 1, 1, :subBy, :vlink, :notes, :isDraft, :isLate, :subAt
           )`,
          {
            vid: verId,
            bid: r.BOOKING_ID,
            sid: r.SUBMISSION_ID,
            subBy: r.SUBMITTED_BY,
            vlink: r.VIDEO_LINK || null,
            notes: r.NOTES || null,
            isDraft: r.IS_DRAFT || 0,
            isLate,
            subAt: r.SUBMITTED_AT || r.CREATED_AT,
          }
        );

        const files = await conn.execute(
          `SELECT original_name, stored_name, file_size, mime_type, uploaded_at
             FROM submission_files WHERE submission_id = :sid`,
          { sid: r.SUBMISSION_ID }
        );

        for (const f of files.rows) {
          await conn.execute(
            `INSERT INTO submission_version_files (
               file_id, version_id, original_filename, stored_filename, file_path, file_size_bytes, mime_type, created_at
             ) VALUES (
               seq_sub_version_files.NEXTVAL, :vid, :orig, :stored, :fpath, :fsize, :mime, :upAt
             )`,
            {
              vid: verId,
              orig: f.ORIGINAL_NAME,
              stored: f.STORED_NAME,
              fpath: f.STORED_NAME,
              fsize: f.FILE_SIZE,
              mime: f.MIME_TYPE,
              upAt: f.UPLOADED_AT || new Date(),
            }
          );
        }
      }
      console.log(`✓ Migrated ${unmigrated.rows.length} existing submissions to Version 1.`);

      console.log('--- Step 4: Create RUBRIC_EVALUATIONS and RUBRIC_SCORES ---');
      try {
        await conn.execute(`
          CREATE TABLE rubric_evaluations (
            evaluation_id    NUMBER(10) PRIMARY KEY,
            booking_id       NUMBER(10) NOT NULL REFERENCES bookings(booking_id) ON DELETE CASCADE,
            submission_id    NUMBER(10) REFERENCES presentation_submissions(submission_id) ON DELETE CASCADE,
            rubric_id        NUMBER(10) REFERENCES rubrics(rubric_id),
            student_id       NUMBER(10) REFERENCES students(student_id),
            total_score      NUMBER(5, 2),
            status           VARCHAR2(20) DEFAULT 'draft' NOT NULL CHECK (status IN ('draft', 'published')),
            graded_by        NUMBER(10) NOT NULL REFERENCES users(user_id),
            graded_at        TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
            overall_feedback CLOB,
            created_at       TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
            updated_at       TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL
          )
        `);
        console.log('✓ Created rubric_evaluations table.');
      } catch (e) {
        if (e.errorNum === 955) {
          console.log('• Table rubric_evaluations already exists.');
        } else {
          throw e;
        }
      }

      try {
        await conn.execute(`CREATE SEQUENCE seq_rubric_evaluations START WITH 1 INCREMENT BY 1 NOCACHE`);
      } catch (e) {
        if (e.errorNum !== 955) throw e;
      }

      try {
        await conn.execute(`
          CREATE OR REPLACE TRIGGER trg_rubric_eval_bi
          BEFORE INSERT ON rubric_evaluations FOR EACH ROW
          WHEN (NEW.evaluation_id IS NULL)
          BEGIN
            :NEW.evaluation_id := seq_rubric_evaluations.NEXTVAL;
          END;
        `);
      } catch (e) {
        console.warn('Trigger warning:', e.message);
      }

      try {
        await conn.execute(`
          CREATE TABLE rubric_scores (
            score_id         NUMBER(10) PRIMARY KEY,
            evaluation_id    NUMBER(10) NOT NULL REFERENCES rubric_evaluations(evaluation_id) ON DELETE CASCADE,
            criterion_id     NUMBER(10) NOT NULL REFERENCES rubric_criteria(criterion_id),
            score            NUMBER(5, 2) NOT NULL,
            feedback         CLOB
          )
        `);
        console.log('✓ Created rubric_scores table.');
      } catch (e) {
        if (e.errorNum === 955) {
          console.log('• Table rubric_scores already exists.');
        } else {
          throw e;
        }
      }

      try {
        await conn.execute(`CREATE SEQUENCE seq_rubric_scores START WITH 1 INCREMENT BY 1 NOCACHE`);
      } catch (e) {
        if (e.errorNum !== 955) throw e;
      }

      try {
        await conn.execute(`
          CREATE OR REPLACE TRIGGER trg_rubric_scores_bi
          BEFORE INSERT ON rubric_scores FOR EACH ROW
          WHEN (NEW.score_id IS NULL)
          BEGIN
            :NEW.score_id := seq_rubric_scores.NEXTVAL;
          END;
        `);
      } catch (e) {
        console.warn('Trigger warning:', e.message);
      }

      console.log('--- Step 5: Seed Default Rubrics for Courses ---');
      const teacherRes = await conn.execute(`SELECT teacher_id FROM teachers WHERE ROWNUM = 1`);
      let authorId = teacherRes.rows[0]?.TEACHER_ID;
      if (!authorId) {
        const adminRes = await conn.execute(`SELECT user_id FROM users WHERE role = 'admin' AND ROWNUM = 1`);
        authorId = adminRes.rows[0]?.USER_ID || 1;
      }

      const coursesRes = await conn.execute(`
        SELECT course_id FROM courses c
         WHERE NOT EXISTS (SELECT 1 FROM rubrics r WHERE r.course_id = c.course_id AND r.is_active = 1)
      `);

      for (const c of coursesRes.rows) {
        const rSeq = await conn.execute(`SELECT seq_rubrics.NEXTVAL AS rid FROM dual`);
        const rubId = rSeq.rows[0].RID;

        await conn.execute(
          `INSERT INTO rubrics (rubric_id, course_id, title, total_marks, is_active, created_by, created_at)
           VALUES (:rid, :cid, 'Standard Presentation Rubric', 100, 1, :auth, SYSTIMESTAMP)`,
          { rid: rubId, cid: c.COURSE_ID, auth: authorId }
        );

        const defaultCriteria = [
          { title: 'Content', desc: 'Depth of research, topic coverage, and relevance', max: 30, order: 1 },
          { title: 'Technical', desc: 'Accuracy of technical concepts, methodology, and implementation', max: 25, order: 2 },
          { title: 'Delivery', desc: 'Clarity of speech, pacing, engagement, and team coordination', max: 20, order: 3 },
          { title: 'Slide Design', desc: 'Visual appeal, structure, readability, and visual aids', max: 15, order: 4 },
          { title: 'Q&A', desc: 'Ability to defend decisions, respond accurately, and address inquiries', max: 10, order: 5 },
        ];

        for (const crit of defaultCriteria) {
          await conn.execute(
            `INSERT INTO rubric_criteria (criterion_id, rubric_id, title, description, max_score, display_order)
             VALUES (seq_rubric_criteria.NEXTVAL, :rubId, :critTitle, :critDesc, :maxScore, :critOrder)`,
            { rubId, critTitle: crit.title, critDesc: crit.desc, maxScore: crit.max, critOrder: crit.order }
          );
        }
      }
      console.log(`✓ Seeded default rubrics for ${coursesRes.rows.length} courses.`);

      console.log('--- Step 6: Seed System Settings ---');
      const settingsToSeed = [
        {
          key: 'ALLOW_LATE_SUBMISSIONS',
          val: '0',
          type: 'int',
          min: 0,
          max: 1,
          desc: 'Allow presentation submissions after deadline marked as late (1 = allow, 0 = block)',
        },
        {
          key: 'GROUP_MARKS_POLICY',
          val: 'shared',
          type: 'string',
          min: null,
          max: null,
          desc: 'Grading policy for group presentations: shared or per_member',
        },
      ];

      for (const s of settingsToSeed) {
        await conn.execute(
          `MERGE INTO system_settings dst
           USING (SELECT :k AS k FROM dual) src
           ON (dst.setting_key = src.k)
           WHEN NOT MATCHED THEN
             INSERT (setting_key, setting_value, value_type, min_value, max_value, description, updated_at)
             VALUES (:k, :v, :t, :minVal, :maxVal, :d, SYSTIMESTAMP)`,
          { k: s.key, v: s.val, t: s.type, minVal: s.min, maxVal: s.max, d: s.desc }
        );
      }
      console.log('✓ Seeded system settings for late submissions and group marks policy.');

      await conn.commit();
      console.log('\nMigration 26 completed successfully.');
    });
  } catch (err) {
    console.error('Migration 26 failed:', err);
    process.exit(1);
  } finally {
    await closePool();
  }
}

runMigration();
