
import { pool } from "../config/db.js";
export async function runMigrations() {
    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        console.log("Running migrations…");

        // ── Users ────────────────────────────────────────────────
        await client.query(`
      CREATE TABLE IF NOT EXISTS users (
        id          SERIAL PRIMARY KEY,
        name        TEXT        NOT NULL,
        email       TEXT        UNIQUE NOT NULL,
        password    TEXT        NOT NULL,
        role        TEXT        NOT NULL CHECK (role IN ('candidate','company','admin')),
        created_at  TIMESTAMP   DEFAULT NOW(),
        updated_at  TIMESTAMP   DEFAULT NOW()
      );
    `);

        // ── Companies ────────────────────────────────────────────
        await client.query(`
      CREATE TABLE IF NOT EXISTS companies (
        id            SERIAL PRIMARY KEY,
        user_id       INT         UNIQUE REFERENCES users(id) ON DELETE CASCADE,
        company_name  TEXT        NOT NULL,
        industry      TEXT,
        website       TEXT,
        logo_url      TEXT,
        description   TEXT,
        created_at    TIMESTAMP   DEFAULT NOW(),
        updated_at    TIMESTAMP   DEFAULT NOW()
      );
    `);

        // ── Candidates ───────────────────────────────────────────
        await client.query(`
      CREATE TABLE IF NOT EXISTS candidates (
        id               SERIAL PRIMARY KEY,
        user_id          INT         UNIQUE REFERENCES users(id) ON DELETE CASCADE,
        phone            TEXT,
        skills           TEXT[]      DEFAULT '{}',
        experience_years INT         DEFAULT 0,
        education        TEXT,
        linkedin_url     TEXT,
        github_url       TEXT,
        created_at       TIMESTAMP   DEFAULT NOW(),
        updated_at       TIMESTAMP   DEFAULT NOW()
      );
    `);

        // ── Jobs ─────────────────────────────────────────────────
        await client.query(`
      CREATE TABLE IF NOT EXISTS jobs (
        id           SERIAL PRIMARY KEY,
        company_id   INT         REFERENCES companies(id) ON DELETE CASCADE,
        title        TEXT        NOT NULL,
        description  TEXT,
        skills       TEXT[]      DEFAULT '{}',
        location     TEXT,
        job_type     TEXT,              -- full-time, part-time, contract, internship
        salary_min   INT,
        salary_max   INT,
        deadline     DATE,
        is_active    BOOLEAN     DEFAULT true,
        created_at   TIMESTAMP   DEFAULT NOW(),
        updated_at   TIMESTAMP   DEFAULT NOW()
      );
    `);

        // ── Applications ─────────────────────────────────────────
        await client.query(`
      CREATE TABLE IF NOT EXISTS applications (
        id                  SERIAL PRIMARY KEY,
        job_id              INT         REFERENCES jobs(id) ON DELETE CASCADE,
        candidate_id        INT         REFERENCES users(id) ON DELETE CASCADE,
        status              TEXT        DEFAULT 'applied'
                              CHECK (status IN (
                                'applied','resume_reviewed','shortlisted',
                                'rejected','test_invited','test_in_progress',
                                'test_completed','hired'
                              )),
        cover_letter        TEXT,
        resume_path         TEXT,
        resume_score        FLOAT,
        ai_resume_feedback  JSONB,
        test_score          FLOAT,
        final_score         FLOAT,
        created_at          TIMESTAMP   DEFAULT NOW(),
        updated_at          TIMESTAMP   DEFAULT NOW(),
        UNIQUE (job_id, candidate_id)
      );
    `);

        // ── Test Sessions ─────────────────────────────────────────
        await client.query(`
      CREATE TABLE IF NOT EXISTS test_sessions (
        id              SERIAL PRIMARY KEY,
        application_id  INT         REFERENCES applications(id) ON DELETE CASCADE,
        questions       JSONB       NOT NULL,
        duration_minutes INT        DEFAULT 45,
        status          TEXT        DEFAULT 'in_progress'
                          CHECK (status IN ('in_progress','completed','abandoned')),
        started_at      TIMESTAMP   DEFAULT NOW(),
        submitted_at    TIMESTAMP,
        mcq_answers     JSONB,
        coding_answers  JSONB,
        mcq_score       FLOAT,
        coding_score    FLOAT,
        total_score     FLOAT,
        created_at      TIMESTAMP   DEFAULT NOW()
      );
    `);

        // ── Proctoring Sessions ───────────────────────────────────
        await client.query(`
      CREATE TABLE IF NOT EXISTS proctoring_sessions (
        id                   SERIAL PRIMARY KEY,
        application_id       INT     UNIQUE REFERENCES applications(id) ON DELETE CASCADE,
        tab_switches         INT     DEFAULT 0,
        window_switches      INT     DEFAULT 0,
        face_away_count      INT     DEFAULT 0,
        multiple_faces_count INT     DEFAULT 0,
        is_flagged           BOOLEAN DEFAULT false,
        flag_reasons         JSONB   DEFAULT '[]',
        created_at           TIMESTAMP DEFAULT NOW(),
        updated_at           TIMESTAMP DEFAULT NOW()
      );
    `);
        await client.query(`
 CREATE TABLE IF NOT EXISTS job_tests (
  id SERIAL PRIMARY KEY,
  job_id INT REFERENCES jobs(id) ON DELETE CASCADE UNIQUE,
  questions JSONB NOT NULL,
  duration_minutes INTEGER DEFAULT 60,
  created_at TIMESTAMP DEFAULT NOW()
);
    `);
        // ── Proctor Events (granular log) ─────────────────────────
        await client.query(`
      CREATE TABLE IF NOT EXISTS proctor_events (
        id              SERIAL PRIMARY KEY,
        application_id  INT       REFERENCES applications(id) ON DELETE CASCADE,
        event_type      TEXT      NOT NULL,
        detail          JSONB,
        created_at      TIMESTAMP DEFAULT NOW()
      );
    `);

        // ── Indexes ───────────────────────────────────────────────
        await client.query(`
      CREATE INDEX IF NOT EXISTS idx_jobs_company       ON jobs(company_id);
      CREATE INDEX IF NOT EXISTS idx_jobs_active        ON jobs(is_active);
      CREATE INDEX IF NOT EXISTS idx_apps_job           ON applications(job_id);
      CREATE INDEX IF NOT EXISTS idx_apps_candidate     ON applications(candidate_id);
      CREATE INDEX IF NOT EXISTS idx_apps_status        ON applications(status);
      CREATE INDEX IF NOT EXISTS idx_proctor_app        ON proctor_events(application_id);
    `);

        await client.query("COMMIT");
        console.log("✅  Migrations complete");
    } catch (err) {
        await client.query("ROLLBACK");
        console.error("Migration failed:", err);
        throw err;
    } finally {
        client.release();
    }
}