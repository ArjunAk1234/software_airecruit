// ============================================================
//  routes.js  –  All route handlers (auth + company + candidate + test)
//  Import this file and mount with:  app.use("/api", routes)
//  OR keep the per-file imports in server.js (already done there).
//  This file re-exports every router for convenience.
// ============================================================

// ── Auth Router ─────────────────────────────────────────────
import { Router } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { pool } from "./config/db.js";
import { authenticate } from "./middleware/auth.middleware.js";
import { authorize } from "./middleware/role.middleware.js";
import multer from "multer";
import path from "path";
import fs from "fs";
import Anthropic from "@anthropic-ai/sdk";

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// ────────────────────────────────────────────────────────────
//  HELPER: sign JWT
// ────────────────────────────────────────────────────────────
const signToken = (user) =>
  jwt.sign(
    { id: user.id, email: user.email, role: user.role },
    process.env.JWT_SECRET,
    { expiresIn: "7d" }
  );

// ============================================================
//  1.  AUTH ROUTES  (/api/auth)
// ============================================================
export const authRouter = Router();

// POST /api/auth/register
authRouter.post("/register", async (req, res, next) => {
  try {
    const { name, email, password, role, companyName } = req.body;

    if (!["candidate", "company"].includes(role))
      return res.status(400).json({ error: "role must be candidate or company" });

    const hash = await bcrypt.hash(password, 12);

    const { rows } = await pool.query(
      "INSERT INTO users (name, email, password, role) VALUES ($1,$2,$3,$4) RETURNING id, name, email, role",
      [name, email, hash, role]
    );
    const user = rows[0];

    // If company, create company profile
    if (role === "company") {
      await pool.query(
        "INSERT INTO companies (user_id, company_name) VALUES ($1,$2)",
        [user.id, companyName || name]
      );
    }

    if (role === "candidate") {
      await pool.query(
        "INSERT INTO candidates (user_id) VALUES ($1)",
        [user.id]
      );
    }

    res.status(201).json({ token: signToken(user), user });
  } catch (err) {
    if (err.code === "23505")
      return res.status(409).json({ error: "Email already registered" });
    next(err);
  }
});

// POST /api/auth/login
authRouter.post("/login", async (req, res, next) => {
  try {
    const { email, password } = req.body;
    const { rows } = await pool.query("SELECT * FROM users WHERE email=$1", [email]);
    const user = rows[0];

    if (!user || !(await bcrypt.compare(password, user.password)))
      return res.status(401).json({ error: "Invalid credentials" });

    res.json({ token: signToken(user), user: { id: user.id, name: user.name, email: user.email, role: user.role } });
  } catch (err) { next(err); }
});

// GET /api/auth/me
authRouter.get("/me", authenticate, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      "SELECT id, name, email, role FROM users WHERE id=$1",
      [req.user.id]
    );
    res.json(rows[0]);
  } catch (err) { next(err); }
});

// ============================================================
//  2.  COMPANY ROUTES  (/api/company)
// ============================================================
export const companyRouter = Router();
companyRouter.use(authenticate, authorize("company"));

// POST /api/company/jobs  – Create a job
companyRouter.post("/jobs", async (req, res, next) => {
  try {
    const { title, description, skills, location, jobType, salaryMin, salaryMax, deadline } = req.body;

    const companyRes = await pool.query(
      "SELECT id FROM companies WHERE user_id=$1", [req.user.id]
    );
    const companyId = companyRes.rows[0]?.id;
    if (!companyId) return res.status(404).json({ error: "Company profile not found" });

    const { rows } = await pool.query(
      `INSERT INTO jobs
         (company_id, title, description, skills, location, job_type, salary_min, salary_max, deadline)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       RETURNING *`,
      [companyId, title, description, skills || [], location, jobType, salaryMin, salaryMax, deadline]
    );
    res.status(201).json(rows[0]);
  } catch (err) { next(err); }
});

// GET /api/company/jobs  – List own jobs with applicant count
companyRouter.get("/jobs", async (req, res, next) => {
  try {
    const companyRes = await pool.query("SELECT id FROM companies WHERE user_id=$1", [req.user.id]);
    const companyId = companyRes.rows[0]?.id;

    const { rows } = await pool.query(
      `SELECT j.*,
         COUNT(a.id) AS total_applicants,
         COUNT(a.id) FILTER (WHERE a.status='shortlisted') AS shortlisted,
         COUNT(a.id) FILTER (WHERE a.status='rejected') AS rejected,
         COUNT(a.id) FILTER (WHERE a.status='test_invited') AS test_invited,
         COUNT(a.id) FILTER (WHERE a.status='test_completed') AS test_completed,
         COUNT(a.id) FILTER (WHERE a.status='hired') AS hired
       FROM jobs j
       LEFT JOIN applications a ON a.job_id = j.id
       WHERE j.company_id=$1
       GROUP BY j.id
       ORDER BY j.created_at DESC`,
      [companyId]
    );
    res.json(rows);
  } catch (err) { next(err); }
});

// GET /api/company/jobs/:jobId  – Single job detail
companyRouter.get("/jobs/:jobId", async (req, res, next) => {
  try {
    const { rows } = await pool.query("SELECT * FROM jobs WHERE id=$1", [req.params.jobId]);
    if (!rows.length) return res.status(404).json({ error: "Job not found" });
    res.json(rows[0]);
  } catch (err) { next(err); }
});

// PUT /api/company/jobs/:jobId  – Edit job
companyRouter.put("/jobs/:jobId", async (req, res, next) => {
  try {
    const { title, description, skills, location, jobType, salaryMin, salaryMax, deadline, isActive } = req.body;
    const { rows } = await pool.query(
      `UPDATE jobs SET
         title=COALESCE($1,title),
         description=COALESCE($2,description),
         skills=COALESCE($3,skills),
         location=COALESCE($4,location),
         job_type=COALESCE($5,job_type),
         salary_min=COALESCE($6,salary_min),
         salary_max=COALESCE($7,salary_max),
         deadline=COALESCE($8,deadline),
         is_active=COALESCE($9,is_active)
       WHERE id=$10
       RETURNING *`,
      [title, description, skills, location, jobType, salaryMin, salaryMax, deadline, isActive, req.params.jobId]
    );
    res.json(rows[0]);
  } catch (err) { next(err); }
});

// DELETE /api/company/jobs/:jobId
companyRouter.delete("/jobs/:jobId", async (req, res, next) => {
  try {
    await pool.query("DELETE FROM jobs WHERE id=$1", [req.params.jobId]);
    res.json({ message: "Job deleted" });
  } catch (err) { next(err); }
});

// GET /api/company/applicants/:jobId  – All applicants with scores + proctoring flags
companyRouter.get("/applicants/:jobId", async (req, res, next) => {
  try {
    const { status } = req.query; // optional filter
    let query = `
      SELECT
        a.*,
        u.name, u.email,
        c.phone, c.skills AS candidate_skills, c.experience_years,
        ps.tab_switches, ps.window_switches, ps.face_away_count,
        ps.multiple_faces_count, ps.is_flagged, ps.flag_reasons
      FROM applications a
      JOIN users u ON u.id = a.candidate_id
      JOIN candidates c ON c.user_id = a.candidate_id
      LEFT JOIN proctoring_sessions ps ON ps.application_id = a.id
      WHERE a.job_id=$1
    `;
    const params = [req.params.jobId];
    if (status) { query += " AND a.status=$2"; params.push(status); }
    query += " ORDER BY a.final_score DESC NULLS LAST";

    const { rows } = await pool.query(query, params);
    res.json(rows);
  } catch (err) { next(err); }
});

// GET /api/company/ranking/:jobId  – Ranked list (scored candidates only)
companyRouter.get("/ranking/:jobId", async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT a.id, a.candidate_id, a.resume_score, a.test_score, a.final_score,
              a.status, u.name, u.email, c.experience_years,
              ps.is_flagged, ps.flag_reasons
       FROM applications a
       JOIN users u ON u.id = a.candidate_id
       JOIN candidates c ON c.user_id = a.candidate_id
       LEFT JOIN proctoring_sessions ps ON ps.application_id = a.id
       WHERE a.job_id=$1 AND a.final_score IS NOT NULL
       ORDER BY a.final_score DESC`,
      [req.params.jobId]
    );
    res.json(rows);
  } catch (err) { next(err); }
});

// PATCH /api/company/applications/:appId/status  – Update candidate status
companyRouter.patch("/applications/:appId/status", async (req, res, next) => {
  try {
    const { status } = req.body; // shortlisted | rejected | test_invited | hired
    const allowed = ["shortlisted", "rejected", "test_invited", "hired"];
    if (!allowed.includes(status))
      return res.status(400).json({ error: `status must be one of: ${allowed.join(", ")}` });

    const { rows } = await pool.query(
      "UPDATE applications SET status=$1, updated_at=NOW() WHERE id=$2 RETURNING *",
      [status, req.params.appId]
    );
    res.json(rows[0]);
  } catch (err) { next(err); }
});

// GET /api/company/dashboard  – Summary stats
companyRouter.get("/dashboard", async (req, res, next) => {
  try {
    const companyRes = await pool.query("SELECT id FROM companies WHERE user_id=$1", [req.user.id]);
    const companyId = companyRes.rows[0]?.id;

    const { rows } = await pool.query(
      `SELECT
         COUNT(DISTINCT j.id) AS total_jobs,
         COUNT(a.id) AS total_applications,
         COUNT(a.id) FILTER (WHERE a.status='hired') AS total_hired,
         COUNT(a.id) FILTER (WHERE a.status='shortlisted') AS total_shortlisted
       FROM jobs j
       LEFT JOIN applications a ON a.job_id=j.id
       WHERE j.company_id=$1`,
      [companyId]
    );
    res.json(rows[0]);
  } catch (err) { next(err); }
});

// ============================================================
//  3.  CANDIDATE ROUTES  (/api/candidate)
// ============================================================
export const candidateRouter = Router();
candidateRouter.use(authenticate, authorize("candidate"));

// Multer setup for resume uploads
const uploadDir = "./uploads/resumes";
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    cb(null, `${req.user.id}_${Date.now()}${path.extname(file.originalname)}`);
  },
});
const upload = multer({
  storage,
  fileFilter: (_req, file, cb) => {
    const allowed = [".pdf", ".doc", ".docx"];
    if (allowed.includes(path.extname(file.originalname).toLowerCase())) cb(null, true);
    else cb(new Error("Only PDF/DOC/DOCX allowed"));
  },
  limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB
});

// GET /api/candidate/jobs  – Browse active jobs with optional search/filter
candidateRouter.get("/jobs", async (req, res, next) => {
  try {
    const { search, skills, location } = req.query;
    let query = `
      SELECT j.*, c.company_name,
        (SELECT COUNT(*) FROM applications a WHERE a.job_id=j.id) AS applicant_count
      FROM jobs j
      JOIN companies c ON c.id = j.company_id
      WHERE j.is_active=true
    `;
    const params = [];
    if (search) { params.push(`%${search}%`); query += ` AND (j.title ILIKE $${params.length} OR j.description ILIKE $${params.length})`; }
    if (location) { params.push(`%${location}%`); query += ` AND j.location ILIKE $${params.length}`; }
    query += " ORDER BY j.created_at DESC";

    const { rows } = await pool.query(query, params);
    res.json(rows);
  } catch (err) { next(err); }
});

// GET /api/candidate/jobs/:jobId  – Single job
candidateRouter.get("/jobs/:jobId", async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT j.*, c.company_name FROM jobs j
       JOIN companies c ON c.id=j.company_id
       WHERE j.id=$1`,
      [req.params.jobId]
    );
    if (!rows.length) return res.status(404).json({ error: "Job not found" });
    res.json(rows[0]);
  } catch (err) { next(err); }
});

// POST /api/candidate/apply/:jobId  – Apply
candidateRouter.post("/apply/:jobId", async (req, res, next) => {
  try {
    const { coverLetter } = req.body;
    const jobId = req.params.jobId;
    const candidateId = req.user.id;

    // Check if already applied
    const exists = await pool.query(
      "SELECT id FROM applications WHERE job_id=$1 AND candidate_id=$2",
      [jobId, candidateId]
    );
    if (exists.rows.length) return res.status(409).json({ error: "Already applied to this job" });

    const { rows } = await pool.query(
      `INSERT INTO applications (job_id, candidate_id, status, cover_letter)
       VALUES ($1,$2,'applied',$3) RETURNING *`,
      [jobId, candidateId, coverLetter]
    );
    res.status(201).json(rows[0]);
  } catch (err) { next(err); }
});

// POST /api/candidate/applications/:appId/resume  – Upload + AI screen resume
candidateRouter.post(
  "/applications/:appId/resume",
  upload.single("resume"),
  async (req, res, next) => {
    try {
      if (!req.file) return res.status(400).json({ error: "No file uploaded" });
      const appId = req.params.appId;
      const filePath = req.file.path;

      // Fetch the job to know required skills
      const jobRes = await pool.query(
        `SELECT j.title, j.description, j.skills
         FROM jobs j JOIN applications a ON a.job_id=j.id
         WHERE a.id=$1`,
        [appId]
      );
      const job = jobRes.rows[0];

      // Candidate's profile text (from DB)
      const candRes = await pool.query(
        "SELECT * FROM candidates WHERE user_id=$1",
        [req.user.id]
      );
      const cand = candRes.rows[0];

      // ── AI Resume scoring via Claude ──────────────────────
      const prompt = `You are an expert ATS resume screener.
Job Title: ${job.title}
Job Description: ${job.description}
Required Skills: ${(job.skills || []).join(", ")}

Candidate profile (from their account):
Name: ${req.user.name}
Skills listed: ${(cand?.skills || []).join(", ")}
Experience years: ${cand?.experience_years ?? "N/A"}
Education: ${cand?.education ?? "N/A"}

The resume file has been uploaded. Based on the candidate profile and job requirements, score this candidate from 0-100.
Also extract the top 5 matched skills and 3 gaps.

Respond ONLY as valid JSON:
{
  "score": <number 0-100>,
  "matched_skills": ["skill1", "skill2"],
  "missing_skills": ["gap1", "gap2"],
  "recommendation": "shortlist" | "reject",
  "reasoning": "<one sentence>"
}`;

      const aiRes = await client.messages.create({
        model: "claude-sonnet-4-20250514",
        max_tokens: 500,
        messages: [{ role: "user", content: prompt }],
      });

      let aiData;
      try {
        aiData = JSON.parse(aiRes.content[0].text);
      } catch {
        aiData = { score: 50, matched_skills: [], missing_skills: [], recommendation: "shortlist", reasoning: "Manual review needed" };
      }

      const newStatus = aiData.recommendation === "reject" ? "rejected" : "resume_reviewed";

      // Update DB
      await pool.query(
        `UPDATE applications
         SET resume_path=$1, resume_score=$2, ai_resume_feedback=$3, status=$4, updated_at=NOW()
         WHERE id=$5`,
        [filePath, aiData.score, JSON.stringify(aiData), newStatus, appId]
      );

      res.json({
        message: "Resume uploaded and screened",
        score: aiData.score,
        status: newStatus,
        feedback: aiData,
      });
    } catch (err) { next(err); }
  }
);

// GET /api/candidate/applications  – My applications + statuses
candidateRouter.get("/applications", async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT a.*, j.title AS job_title, j.location, j.job_type, c.company_name
       FROM applications a
       JOIN jobs j ON j.id=a.job_id
       JOIN companies c ON c.id=j.company_id
       WHERE a.candidate_id=$1
       ORDER BY a.created_at DESC`,
      [req.user.id]
    );
    res.json(rows);
  } catch (err) { next(err); }
});

// GET /api/candidate/profile  – View profile
candidateRouter.get("/profile", async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT u.name, u.email, c.*
       FROM users u JOIN candidates c ON c.user_id=u.id
       WHERE u.id=$1`,
      [req.user.id]
    );
    res.json(rows[0]);
  } catch (err) { next(err); }
});

// PUT /api/candidate/profile  – Update profile
candidateRouter.put("/profile", async (req, res, next) => {
  try {
    const { phone, skills, experienceYears, education, linkedinUrl, githubUrl } = req.body;
    const { rows } = await pool.query(
      `UPDATE candidates SET
         phone=COALESCE($1,phone),
         skills=COALESCE($2,skills),
         experience_years=COALESCE($3,experience_years),
         education=COALESCE($4,education),
         linkedin_url=COALESCE($5,linkedin_url),
         github_url=COALESCE($6,github_url),
         updated_at=NOW()
       WHERE user_id=$7 RETURNING *`,
      [phone, skills, experienceYears, education, linkedinUrl, githubUrl, req.user.id]
    );
    res.json(rows[0]);
  } catch (err) { next(err); }
});

// ============================================================
//  4.  TEST ROUTES  (/api/test)
// ============================================================
export const testRouter = Router();
testRouter.use(authenticate);

// // GET /api/test/:appId/start  – Generate AI questions and start test session
// testRouter.get("/:appId/start", authorize("candidate"), async (req, res, next) => {
//   try {
//     const appId = req.params.appId;

//     // Verify candidate owns this application and is test_invited
//     const appRes = await pool.query(
//       `SELECT a.*, j.title, j.description, j.skills
//        FROM applications a JOIN jobs j ON j.id=a.job_id
//        WHERE a.id=$1 AND a.candidate_id=$2`,
//       [appId, req.user.id]
//     );
//     const app = appRes.rows[0];
//     if (!app) return res.status(404).json({ error: "Application not found" });
//     if (!["test_invited", "shortlisted", "resume_reviewed"].includes(app.status))
//       return res.status(403).json({ error: "Not authorized to take this test" });

//     // Check if questions already generated
//     const existingQ = await pool.query(
//       "SELECT * FROM test_sessions WHERE application_id=$1 ORDER BY created_at DESC LIMIT 1",
//       [appId]
//     );
//     if (existingQ.rows.length && existingQ.rows[0].status === "in_progress") {
//       return res.json({
//         sessionId: existingQ.rows[0].id,
//         questions: existingQ.rows[0].questions,
//         durationMinutes: existingQ.rows[0].duration_minutes,
//         startedAt: existingQ.rows[0].started_at,
//       });
//     }

//     // ── AI Question Generation ────────────────────────────
//     const prompt = `You are a technical interviewer. Generate a test for a candidate applying for: "${app.title}".
// Required skills: ${(app.skills || []).join(", ")}

// Generate EXACTLY:
// - 5 MCQ questions (multiple choice, 4 options each, one correct)
// - 2 coding problems (practical, solvable in 20-30 min total)

// Respond ONLY as valid JSON:
// {
//   "mcqs": [
//     {
//       "id": "mcq_1",
//       "type": "mcq",
//       "question": "...",
//       "options": ["A. ...", "B. ...", "C. ...", "D. ..."],
//       "correct": "A",
//       "points": 10
//     }
//   ],
//   "coding": [
//     {
//       "id": "code_1",
//       "type": "coding",
//       "title": "...",
//       "problem": "...",
//       "examples": [{"input": "...", "output": "..."}],
//       "constraints": "...",
//       "language": "any",
//       "points": 25,
//       "starterCode": "// Write your solution here\nfunction solution() {\n\n}"
//     }
//   ]
// }`;

//     const aiRes = await client.messages.create({
//       model: "claude-sonnet-4-20250514",
//       max_tokens: 2000,
//       messages: [{ role: "user", content: prompt }],
//     });

//     let questions;
//     try {
//       questions = JSON.parse(aiRes.content[0].text);
//     } catch {
//       return res.status(500).json({ error: "Failed to generate questions" });
//     }

//     const DURATION_MINUTES = 45;

//     // Save session
//     const sessionRes = await pool.query(
//       `INSERT INTO test_sessions
//          (application_id, questions, duration_minutes, status, started_at)
//        VALUES ($1,$2,$3,'in_progress',NOW())
//        RETURNING *`,
//       [appId, JSON.stringify(questions), DURATION_MINUTES]
//     );

//     // Update application status
//     await pool.query(
//       "UPDATE applications SET status='test_in_progress', updated_at=NOW() WHERE id=$1",
//       [appId]
//     );

//     // Init proctoring session
//     await pool.query(
//       `INSERT INTO proctoring_sessions (application_id, tab_switches, window_switches, face_away_count, multiple_faces_count, is_flagged, flag_reasons)
//        VALUES ($1, 0, 0, 0, 0, false, '[]')
//        ON CONFLICT (application_id) DO NOTHING`,
//       [appId]
//     );

//     res.json({
//       sessionId: sessionRes.rows[0].id,
//       questions,
//       durationMinutes: DURATION_MINUTES,
//       startedAt: sessionRes.rows[0].started_at,
//     });
//   } catch (err) { next(err); }
// });

// POST /api/test/:appId/submit  – Submit answers + grade
testRouter.post("/:appId/submit", authorize("candidate"), async (req, res, next) => {
  try {
    const appId = req.params.appId;
    const { sessionId, mcqAnswers, codingAnswers } = req.body;
    // mcqAnswers: { "mcq_1": "A", "mcq_2": "C", ... }
    // codingAnswers: { "code_1": "function solution() {...}", "code_2": "..." }

    // Fetch session + questions
    const sessRes = await pool.query(
      "SELECT * FROM test_sessions WHERE id=$1 AND application_id=$2",
      [sessionId, appId]
    );
    const session = sessRes.rows[0];
    if (!session) return res.status(404).json({ error: "Test session not found" });
    if (session.status === "completed") return res.status(409).json({ error: "Test already submitted" });

    const questions = session.questions;

    // ── Grade MCQs ────────────────────────────────────────
    let mcqScore = 0;
    let mcqTotal = 0;
    const mcqResults = [];

    for (const q of questions.mcqs) {
      mcqTotal += q.points;
      const given = mcqAnswers?.[q.id];
      const correct = given?.charAt(0).toUpperCase() === q.correct.toUpperCase();
      if (correct) mcqScore += q.points;
      mcqResults.push({ id: q.id, given, correct: q.correct, isCorrect: correct, points: correct ? q.points : 0 });
    }

    // ── Grade Coding via Claude ───────────────────────────
    let codingScore = 0;
    let codingTotal = 0;
    const codingResults = [];

    for (const q of questions.coding) {
      codingTotal += q.points;
      const submission = codingAnswers?.[q.id] || "";

      if (!submission.trim()) {
        codingResults.push({ id: q.id, score: 0, feedback: "No submission" });
        continue;
      }

      const evalPrompt = `You are a strict code evaluator.

        Problem:
        ${q.problem}

        Candidate's solution:
        \`\`\`
        ${submission}
        \`\`\`

        Score this solution from 0 to ${q.points} based on:
        1. Correctness (50%)
        2. Code quality / readability (25%)
        3. Edge case handling (25%)

        Respond ONLY as valid JSON:
        {
          "score": <number>,
          "correctness": "<brief>",
          "quality": "<brief>",
          "edge_cases": "<brief>",
          "overall_feedback": "<2 sentences>"
        }`;

      try {
        const codeRes = await client.messages.create({
          model: "claude-sonnet-4-20250514",
          max_tokens: 400,
          messages: [{ role: "user", content: evalPrompt }],
        });
        const evaluation = JSON.parse(codeRes.content[0].text);
        codingScore += Math.min(evaluation.score, q.points);
        codingResults.push({ id: q.id, score: evaluation.score, feedback: evaluation });
      } catch {
        codingScore += Math.round(q.points * 0.4); // fallback
        codingResults.push({ id: q.id, score: Math.round(q.points * 0.4), feedback: "Auto-graded" });
      }
    }

    const totalPossible = mcqTotal + codingTotal;
    const totalEarned = mcqScore + codingScore;
    const testScorePercent = totalPossible > 0 ? Math.round((totalEarned / totalPossible) * 100) : 0;

    // Update test session
    await pool.query(
      `UPDATE test_sessions SET
         status='completed', submitted_at=NOW(),
         mcq_answers=$1, coding_answers=$2,
         mcq_score=$3, coding_score=$4, total_score=$5
       WHERE id=$6`,
      [JSON.stringify(mcqAnswers), JSON.stringify(codingAnswers), mcqScore, codingScore, testScorePercent, sessionId]
    );

    // Fetch resume_score to calculate final
    const appRes = await pool.query("SELECT resume_score FROM applications WHERE id=$1", [appId]);
    const resumeScore = appRes.rows[0]?.resume_score || 0;

    // Final = Resume(40%) + Test(60%)  [no interview in this version]
    const finalScore = Math.round(resumeScore * 0.4 + testScorePercent * 0.6);

    await pool.query(
      `UPDATE applications SET
         test_score=$1, final_score=$2, status='test_completed', updated_at=NOW()
       WHERE id=$3`,
      [testScorePercent, finalScore, appId]
    );

    res.json({
      message: "Test submitted successfully",
      mcqScore,
      codingScore,
      testScorePercent,
      finalScore,
      mcqResults,
      codingResults,
    });
  } catch (err) { next(err); }
});

// ── PROCTORING ENDPOINTS ──────────────────────────────────

// POST /api/test/:appId/proctor/event  – Candidate sends proctoring violations
testRouter.post("/:appId/proctor/event", authorize("candidate"), async (req, res, next) => {
  try {
    const { eventType, detail } = req.body;
    // eventType: tab_switch | window_switch | face_away | multiple_faces | copy_paste
    const appId = req.params.appId;

    const colMap = {
      tab_switch: "tab_switches",
      window_switch: "window_switches",
      face_away: "face_away_count",
      multiple_faces: "multiple_faces_count",
    };

    const col = colMap[eventType];
    if (!col) return res.status(400).json({ error: "Unknown event type" });

    // Increment counter + log in events table
    await pool.query(
      `UPDATE proctoring_sessions
       SET ${col}=${col}+1, updated_at=NOW()
       WHERE application_id=$1`,
      [appId]
    );

    await pool.query(
      "INSERT INTO proctor_events (application_id, event_type, detail) VALUES ($1,$2,$3)",
      [appId, eventType, JSON.stringify(detail || {})]
    );

    // Auto-flag if thresholds exceeded
    const thresholds = { tab_switches: 3, window_switches: 3, face_away_count: 5, multiple_faces_count: 2 };
    const psRes = await pool.query("SELECT * FROM proctoring_sessions WHERE application_id=$1", [appId]);
    const ps = psRes.rows[0];

    const flags = [];
    if (ps.tab_switches >= thresholds.tab_switches) flags.push("Excessive tab switching");
    if (ps.window_switches >= thresholds.window_switches) flags.push("Excessive window switching");
    if (ps.face_away_count >= thresholds.face_away_count) flags.push("Frequent face away from screen");
    if (ps.multiple_faces_count >= thresholds.multiple_faces_count) flags.push("Multiple faces detected");

    if (flags.length) {
      await pool.query(
        "UPDATE proctoring_sessions SET is_flagged=true, flag_reasons=$1, updated_at=NOW() WHERE application_id=$2",
        [JSON.stringify(flags), appId]
      );
    }

    // Emit to company via socket (import io from server.js in production)
    // io.to(`test_${appId}`).emit("proctor_event", { appId, eventType, detail, flags });

    res.json({ recorded: true, currentFlags: flags });
  } catch (err) { next(err); }
});

// GET /api/test/:appId/proctor/report  – Company views proctor report
testRouter.get("/:appId/proctor/report", authorize("company"), async (req, res, next) => {
  try {
    const { rows: ps } = await pool.query(
      "SELECT * FROM proctoring_sessions WHERE application_id=$1",
      [req.params.appId]
    );
    const { rows: events } = await pool.query(
      "SELECT * FROM proctor_events WHERE application_id=$1 ORDER BY created_at ASC",
      [req.params.appId]
    );
    res.json({ summary: ps[0], events });
  } catch (err) { next(err); }
});

// GET /api/test/:appId/result  – Candidate views their result
testRouter.get("/:appId/result", authorize("candidate"), async (req, res, next) => {
  try {
    const { rows: app } = await pool.query(
      "SELECT resume_score, test_score, final_score, status FROM applications WHERE id=$1 AND candidate_id=$2",
      [req.params.appId, req.user.id]
    );
    if (!app.length) return res.status(404).json({ error: "Application not found" });

    const { rows: sess } = await pool.query(
      "SELECT mcq_score, coding_score, total_score, mcq_answers, submitted_at FROM test_sessions WHERE application_id=$1 ORDER BY created_at DESC LIMIT 1",
      [req.params.appId]
    );

    res.json({ application: app[0], testSession: sess[0] || null });
  } catch (err) { next(err); }
});



// GET /api/company/applications/:appId/details - Comprehensive Phase-by-Phase Result
companyRouter.get("/applications/:appId/details", async (req, res, next) => {
  try {
    const appId = req.params.appId;

    // 1. Get Application & Resume Status
    const appRes = await pool.query(
      `SELECT a.*, u.name, u.email, c.skills as profile_skills, c.experience_years
       FROM applications a
       JOIN users u ON u.id = a.candidate_id
       JOIN candidates c ON c.user_id = a.candidate_id
       WHERE a.id = $1`, [appId]
    );

    if (appRes.rows.length === 0) return res.status(404).json({ error: "Application not found" });
    const application = appRes.rows[0];

    // 2. Get Test Session results
    const testRes = await pool.query(
      `SELECT status, mcq_score, coding_score, total_score, submitted_at, mcq_answers, coding_answers 
       FROM test_sessions WHERE application_id = $1`, [appId]
    );

    // 3. Get Proctoring Report
    const proctorRes = await pool.query(
      "SELECT * FROM proctoring_sessions WHERE application_id = $1", [appId]
    );

    res.json({
      candidate: {
        name: application.name,
        email: application.email,
        experience: application.experience_years
      },
      phases: {
        resume_screening: {
          status: application.resume_score ? "completed" : "pending",
          score: application.resume_score,
          feedback: application.ai_resume_feedback // Contains matched/missing skills
        },
        technical_test: {
          status: testRes.rows[0]?.status || "not_started",
          total_score: testRes.rows[0]?.total_score,
          mcq_score: testRes.rows[0]?.mcq_score,
          coding_score: testRes.rows[0]?.coding_score,
          details: testRes.rows[0]
        },
        proctoring: {
          is_flagged: proctorRes.rows[0]?.is_flagged || false,
          flags: proctorRes.rows[0]?.flag_reasons || [],
          violations: {
            tab_switches: proctorRes.rows[0]?.tab_switches,
            face_away: proctorRes.rows[0]?.face_away_count
          }
        }
      },
      final_score: application.final_score,
      current_status: application.status
    });
  } catch (err) { next(err); }
});

// POST /api/company/jobs/:jobId/test - Create/Set a test for a job
// This allows companies to define the questions instead of auto-generating per candidate
companyRouter.post("/jobs/:jobId/test", async (req, res, next) => {
  try {
    const { jobId } = req.params;
    const { questions, duration_minutes } = req.body;
    // questions should follow the { mcqs: [], coding: [] } structure

    // Store the test template in a new column or table. 
    // For this implementation, we'll assume a 'job_tests' table exists or add a 'test_template' to 'jobs'
    const { rows } = await pool.query(
      `INSERT INTO job_tests (job_id, questions, duration_minutes)
       VALUES ($1, $2, $3)
       ON CONFLICT (job_id) DO UPDATE SET questions=$2, duration_minutes=$3
       RETURNING *`,
      [jobId, JSON.stringify(questions), duration_minutes || 60]
    );

    res.status(201).json({ message: "Test created for job", test: rows[0] });
  } catch (err) { next(err); }
});

// POST /api/company/jobs/:jobId/generate-test-ai - AI suggest a test for company to review
companyRouter.post("/jobs/:jobId/generate-test-ai", async (req, res, next) => {
  try {
    const { jobId } = req.params;
    const jobRes = await pool.query("SELECT title, description, skills FROM jobs WHERE id=$1", [jobId]);
    const job = jobRes.rows[0];

    const prompt = `Generate a technical test for ${job.title}. Skills: ${job.skills.join(",")}. 
      Return JSON with 5 mcqs and 2 coding questions. (Same structure as defined before)`;

    const aiRes = await client.messages.create({
      model: "claude-sonnet-4-20250514",
      max_tokens: 2000,
      messages: [{ role: "user", content: prompt }],
    });

    const questions = JSON.parse(aiRes.content[0].text);
    res.json({ suggested_test: questions });
  } catch (err) { next(err); }
});




testRouter.get("/:appId/start", authorize("candidate"), async (req, res, next) => {
  try {
    const appId = req.params.appId;

    // 1. Get Application and check for a pre-defined job test
    const appRes = await pool.query(
      `SELECT a.*, j.id as job_id, jt.questions as predefined_questions, jt.duration_minutes as predefined_duration
       FROM applications a 
       JOIN jobs j ON j.id = a.job_id
       LEFT JOIN job_tests jt ON jt.job_id = j.id
       WHERE a.id=$1 AND a.candidate_id=$2`,
      [appId, req.user.id]
    );

    const app = appRes.rows[0];
    if (!app) return res.status(404).json({ error: "Application not found" });

    // 2. Check for existing session
    const existingSess = await pool.query(
      "SELECT * FROM test_sessions WHERE application_id=$1", [appId]
    );
    if (existingSess.rows.length > 0) {
      return res.json(existingSess.rows[0]);
    }

    // 3. Use Company's Predefined Test OR Generate New AI Test
    let questions, duration;

    if (app.predefined_questions) {
      questions = app.predefined_questions;
      duration = app.predefined_duration;
    } else {

      try {
        const appId = req.params.appId;

        // Verify candidate owns this application and is test_invited
        const appRes = await pool.query(
          `SELECT a.*, j.title, j.description, j.skills
       FROM applications a JOIN jobs j ON j.id=a.job_id
       WHERE a.id=$1 AND a.candidate_id=$2`,
          [appId, req.user.id]
        );
        const app = appRes.rows[0];
        if (!app) return res.status(404).json({ error: "Application not found" });
        if (!["test_invited", "shortlisted", "resume_reviewed"].includes(app.status))
          return res.status(403).json({ error: "Not authorized to take this test" });

        // Check if questions already generated
        const existingQ = await pool.query(
          "SELECT * FROM test_sessions WHERE application_id=$1 ORDER BY created_at DESC LIMIT 1",
          [appId]
        );
        if (existingQ.rows.length && existingQ.rows[0].status === "in_progress") {
          return res.json({
            sessionId: existingQ.rows[0].id,
            questions: existingQ.rows[0].questions,
            durationMinutes: existingQ.rows[0].duration_minutes,
            startedAt: existingQ.rows[0].started_at,
          });
        }

        // ── AI Question Generation ────────────────────────────
        const prompt = `You are a technical interviewer. Generate a test for a candidate applying for: "${app.title}".
Required skills: ${(app.skills || []).join(", ")}

Generate EXACTLY:
- 5 MCQ questions (multiple choice, 4 options each, one correct)
- 2 coding problems (practical, solvable in 20-30 min total)

Respond ONLY as valid JSON:
{
  "mcqs": [
    {
      "id": "mcq_1",
      "type": "mcq",
      "question": "...",
      "options": ["A. ...", "B. ...", "C. ...", "D. ..."],
      "correct": "A",
      "points": 10
    }
  ],
  "coding": [
    {
      "id": "code_1",
      "type": "coding",
      "title": "...",
      "problem": "...",
      "examples": [{"input": "...", "output": "..."}],
      "constraints": "...",
      "language": "any",
      "points": 25,
      "starterCode": "// Write your solution here\nfunction solution() {\n\n}"
    }
  ]
}`;

        const aiRes = await client.messages.create({
          model: "claude-sonnet-4-20250514",
          max_tokens: 2000,
          messages: [{ role: "user", content: prompt }],
        });

        let questions;
        try {
          questions = JSON.parse(aiRes.content[0].text);
        } catch {
          return res.status(500).json({ error: "Failed to generate questions" });
        }

        const DURATION_MINUTES = 45;

        // Save session
        const sessionRes = await pool.query(
          `INSERT INTO test_sessions
         (application_id, questions, duration_minutes, status, started_at)
       VALUES ($1,$2,$3,'in_progress',NOW())
       RETURNING *`,
          [appId, JSON.stringify(questions), DURATION_MINUTES]
        );

        // Update application status
        await pool.query(
          "UPDATE applications SET status='test_in_progress', updated_at=NOW() WHERE id=$1",
          [appId]
        );

        // Init proctoring session
        await pool.query(
          `INSERT INTO proctoring_sessions (application_id, tab_switches, window_switches, face_away_count, multiple_faces_count, is_flagged, flag_reasons)
       VALUES ($1, 0, 0, 0, 0, false, '[]')
       ON CONFLICT (application_id) DO NOTHING`,
          [appId]
        );

        res.json({
          sessionId: sessionRes.rows[0].id,
          questions,
          durationMinutes: DURATION_MINUTES,
          startedAt: sessionRes.rows[0].started_at,
        });
      }

      catch (err) { next(err); }



    }

    // 4. Create Session (Existing Logic...)
    const sessionRes = await pool.query(
      `INSERT INTO test_sessions (application_id, questions, duration_minutes, status, started_at)
         VALUES ($1, $2, $3, 'in_progress', NOW()) RETURNING *`,
      [appId, JSON.stringify(questions), duration]
    );

    res.json(sessionRes.rows[0]);
  } catch (err) { next(err); }
});