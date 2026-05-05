// ============================================================
//  config.js  –  DB config + Migrations + All Middleware
//  Folder structure this file represents:
//    config/db.js
//    config/migrations.js
//    middleware/auth.middleware.js
//    middleware/role.middleware.js
//    middleware/error.middleware.js
//  All combined here for the 3-file constraint.
// ============================================================

import pg from "pg";
import jwt from "jsonwebtoken";
import dotenv from "dotenv";
dotenv.config();

// ============================================================
//  DATABASE POOL  (config/db.js)
// ============================================================
export const pool = new pg.Pool({
  host: process.env.DB_HOST || "localhost",
  port: parseInt(process.env.DB_PORT || "5432"),
  database: process.env.DB_NAME || "hiring_platform",
  user: process.env.DB_USER || "postgres",
  password: process.env.DB_PASSWORD || "postgres",
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 2000,
});

pool.on("error", (err) => console.error("PG pool error:", err));

// ============================================================
//  MIGRATIONS  (config/migrations.js)
// ============================================================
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
    job_id UUID REFERENCES jobs(id) ON DELETE CASCADE UNIQUE,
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

// ============================================================
//  AUTH MIDDLEWARE  (middleware/auth.middleware.js)
// ============================================================
export function authenticate(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith("Bearer "))
    return res.status(401).json({ error: "No token provided" });

  const token = authHeader.split(" ")[1];
  try {
    req.user = jwt.verify(token, process.env.JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
}

// ============================================================
//  ROLE MIDDLEWARE  (middleware/role.middleware.js)
// ============================================================
export function authorize(...roles) {
  return (req, res, next) => {
    if (!roles.includes(req.user?.role))
      return res.status(403).json({ error: `Access denied. Required role: ${roles.join(" or ")}` });
    next();
  };
}

// ============================================================
//  ERROR HANDLER  (middleware/error.middleware.js)
// ============================================================
export function errorHandler(err, req, res, _next) {
  console.error("Unhandled error:", err);
  const status = err.status || 500;
  res.status(status).json({
    error: err.message || "Internal server error",
    ...(process.env.NODE_ENV === "development" && { stack: err.stack }),
  });
}

// ============================================================
//  PACKAGE.JSON TEMPLATE  (printed as comment for reference)
// ============================================================
/*
package.json:
{
  "name": "hiring-platform-backend",
  "version": "1.0.0",
  "type": "module",
  "main": "server.js",
  "scripts": {
    "dev": "nodemon server.js",
    "start": "node server.js"
  },
  "dependencies": {
    "@anthropic-ai/sdk": "^0.24.0",
    "bcryptjs": "^2.4.3",
    "cors": "^2.8.5",
    "dotenv": "^16.3.1",
    "express": "^4.18.2",
    "jsonwebtoken": "^9.0.2",
    "multer": "^1.4.5-lts.1",
    "pg": "^8.11.3",
    "socket.io": "^4.7.2"
  },
  "devDependencies": {
    "nodemon": "^3.0.2"
  }
}

.env:
PORT=5000
DB_HOST=localhost
DB_PORT=5432
DB_NAME=hiring_platform
DB_USER=postgres
DB_PASSWORD=your_password
JWT_SECRET=your_super_secret_key_change_this
ANTHROPIC_API_KEY=sk-ant-...
NODE_ENV=development
*/