# Kilo Code — Execution Prompt: Build SlotHive

You are building **SlotHive** end-to-end in this workspace: pure HTML/CSS/JS + Tailwind CSS on the frontend, pure Node.js (core `http` module, no Express/Nest) on the backend, Oracle 11g as the database. No frontend or backend framework.

**Before writing any code, read `docs/SlotHive-Project-Prompt.md` in full.** That file is the authoritative functional/technical spec — folder structure, database schema, every page's field list, business rules, API contract, security rules, and the acceptance checklist. Everything below is additive configuration and a UI/UX redesign mandate layered on top of that spec, not a replacement for it. If anything below conflicts with that file, this prompt wins (it's more recent); otherwise follow that file exactly.

Also read `slothive-prototype.html` in the workspace root — it's the original functional prototype. It defines *behavior* (what every button, modal, and flow does). You are **not** copying its visual design (see §3 below) — only its functionality, which is already captured in the spec file.

---

## 1. Environment & Database Configuration

Put these in a `.env` file at the project root (create `.env.example` alongside it with the same keys but blank/placeholder values — never commit real credentials):

```env
DB_USER=SLOTHIVE
DB_PASSWORD=azizul123
DB_CONNECT_STRING=localhost:1521/XE
ORACLE_CLIENT_LIB_DIR=C:\instantclient-basic-windows.x64-23.26.2.0.0\instantclient_23_0

SESSION_SECRET=<generate a long random value, do not leave this as a placeholder in real .env>
PORT=3000

SMTP_HOST=
SMTP_PORT=
SMTP_USER=
SMTP_PASS=
SMTP_FROM=
```

- `DB_CONNECT_STRING` uses `localhost:1521/XE` as a placeholder service name — confirm the actual listener/service name for the local Oracle 11g instance and correct it if different (e.g. it may be a SID like `localhost:1521:XE` with a colon instead of a slash, depending on how the 11g instance is configured — verify against `tnsnames.ora` or by testing the connection, don't assume).
- **Critical Oracle detail:** node-oracledb's default **Thin mode only supports Oracle Database 12.1 and later**. Since this project targets **Oracle 11g**, the driver **must run in Thick mode**, which requires Oracle Instant Client. Initialize it at server startup, before creating the connection pool:

```js
// server/db/pool.js
const oracledb = require('oracledb');

oracledb.initOracleClient({ libDir: process.env.ORACLE_CLIENT_LIB_DIR });

const pool = await oracledb.createPool({
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  connectString: process.env.DB_CONNECT_STRING,
  poolMin: 2,
  poolMax: 10,
  poolIncrement: 1,
});
```

- If `initOracleClient` throws (e.g. `DPI-1047`), the Instant Client path is wrong or the client isn't installed — treat this as a hard blocker to fix before proceeding, don't silently fall back to Thin mode (it will not work against 11g).
- Run all DDL from the spec's §5 against the `SLOTHIVE` schema/user to set up the schema before writing any application code that queries it.

---

## 2. Security Questions — Seed Data

Seed the `security_questions` table (per spec §5.1 / §7.2) with **exactly these six questions**, active by default:

```sql
INSERT INTO security_questions (question_id, question_text, is_active) VALUES (seq_security_questions.NEXTVAL, 'What is your date of birth?', 1);
INSERT INTO security_questions (question_id, question_text, is_active) VALUES (seq_security_questions.NEXTVAL, 'What is your favorite place?', 1);
INSERT INTO security_questions (question_id, question_text, is_active) VALUES (seq_security_questions.NEXTVAL, 'What is your favorite food?', 1);
INSERT INTO security_questions (question_id, question_text, is_active) VALUES (seq_security_questions.NEXTVAL, 'What is your student ID?', 1);
INSERT INTO security_questions (question_id, question_text, is_active) VALUES (seq_security_questions.NEXTVAL, 'What was the name of your first school?', 1);
INSERT INTO security_questions (question_id, question_text, is_active) VALUES (seq_security_questions.NEXTVAL, 'What is your favorite teacher''s name?', 1);
COMMIT;
```

Notes specific to this list (apply the normalization/hashing rules from spec §7.2/§7.3 to all of them):

- **"What is your date of birth?"** — the answer will typically be entered as a date string. Normalize it consistently (e.g. force a fixed format like `YYYY-MM-DD` in the UI input — use an actual `<input type="date">` for this one specifically, not free text, so trivial formatting differences ("1/2/2000" vs "01-02-2000") can't cause a legitimate user to fail their own security check) before hashing.
- **"What is your student ID?"** — this question is meaningful for the Student role; it will appear as an option for teachers/admins too since the bank is shared across roles — that's acceptable (they simply won't pick it, or Kilo Code may optionally filter this specific option out of the dropdown for non-student signups if that's a trivial conditional to add — not required, don't over-engineer it).
- Keep the "Write my own question…" custom option from the spec (§7.2) available in the dropdown alongside these six — it's still part of the "select or set" requirement and isn't replaced by this fixed list, it's supplemented by it.

---

## 3. UI/UX Redesign Mandate — Match the Provided PDF

There is a **design PDF** that defines the target visual language for this entire project. Place it at:

```
docs/design-prototype.pdf
```

**Before implementing any page, open and study that PDF thoroughly.** Extract and document (write this to `docs/design-tokens.md` as your own working reference before touching any HTML/CSS) the following, precisely as shown in the PDF — don't approximate from memory or reuse the old prototype's color palette:

- **Color palette** — background layers, surface/card colors, border colors, text primary/secondary/tertiary, accent color(s), success/warning/danger colors. Convert these into the `tailwind.config.js` `theme.extend.colors` block (replacing the placeholder token names inherited from `slothive-prototype.html`).
- **Typography** — font family/families used, the type scale (heading sizes, body size, small/caption size), font weights used at each level, line-height conventions.
- **Spacing & layout grid** — page padding, card padding, gap sizes between elements, sidebar width, content max-width, breakpoints if multiple layouts are shown.
- **Navigation pattern** — sidebar vs. topbar vs. both, how the active route is indicated, how role-switching or user menu is presented, icon style used in navigation.
- **Component styles** — button variants (primary/secondary/ghost/danger) and their states (hover/active/disabled), form input styling, table styling, modal/dialog chrome, badges/status chips, cards, stat/metric cards, empty states, toasts/notifications — match exactly what's shown in the PDF for each of these, not the older prototype's styling.
- **Iconography** — if the PDF uses a specific icon set/style, match it; otherwise keep Tabler Icons as specified in the spec but restyle their weight/size/color to match the PDF.

### Redesign scope
Apply the extracted design system to **every single page** listed in the spec (§4/§8): all auth pages, all student pages, all teacher pages, all admin pages, and every shared component (sidebar, topbar, modals, toasts). No page should retain the old prototype's visual styling — layout structure, colors, typography, spacing, component chrome, and navigation must all match the PDF consistently across the whole app. The result should look and feel like **one cohesive, professional product**, not a patchwork of old and new styling.

### What must NOT change
This is a **visual** redesign only. Do not drop, simplify, or alter any of the following, which come from the functional spec and the original prototype's behavior:
- Any field, form, filter, table column, or button/action documented in the spec.
- Any business rule (§9 of the spec): one-active-booking-per-course, atomic slot booking, waitlist behavior, case-insensitive course-name uniqueness, 10-minute minimum slot duration, teacher double-booking conflict checks, soft-delete-everywhere, cancellation windows, locked profile fields, group booking rules, booking tokens.
- Any API contract, database schema, or security requirement from the spec.
- The security-question-based forgot-password flow (spec §7.3–§7.5) and the six questions above.

If the PDF's layout for a given page genuinely can't accommodate a piece of required functionality as literally drawn (e.g. it shows fewer columns than the spec's table needs), preserve the functionality and adapt the layout to fit it — don't drop data or actions to match the mockup exactly. Flag any such case in `docs/design-tokens.md` rather than silently deciding.

---

## 4. Build Order

Follow the phased plan in spec §16, with this UI/UX work folded in as follows:

1. **Setup**: `.env`, DB connection (Thick mode, §1 above), run all DDL + seed data (including §2's security questions) against `SLOTHIVE`.
2. **Design system extraction**: read the PDF, produce `docs/design-tokens.md`, build out `tailwind.config.js` and `public/css/input.css` (base component classes: buttons, cards, inputs, badges, etc.) before building any individual page, so every page you build afterward consumes the same tokens instead of drifting.
3. **Auth pages** (login, signup with security question picker, forgot password 3-step flow) — styled to the new design system from the start.
4. **Remaining pages**, role by role (teacher rooms/slots → student browsing/booking → bookings management → counseling → admin), each built directly against the new design system — do not build against old prototype styling and restyle later.
5. Final pass: go through every page side-by-side with the PDF and the spec's acceptance checklist (§17) and confirm both visual consistency and functional completeness.

---

## 5. Definition of Done

- Every item in spec §17's acceptance checklist passes.
- Every page visually matches the PDF's design system (colors, type, spacing, components, nav) — verified page-by-page, not just spot-checked.
- The app runs against a real Oracle 11g instance in Thick mode using the configured Instant Client path, with the `SLOTHIVE` user, no connection errors.
- Signup lets a user pick one of the six seeded questions or write a custom one; forgot-password correctly challenges with that same question and enforces the lockout rule from spec §7.3.
- `.env` holds all secrets; nothing sensitive is hardcoded in source.
