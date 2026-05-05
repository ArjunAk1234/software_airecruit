import { Router } from "express";
import { pool } from "../config/db.js";
import { authenticate } from "../middleware/auth.middleware.js";
import { authorize } from "../middleware/role.middleware.js";
import Anthropic from "@anthropic-ai/sdk";

const router = Router();
const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

router.use(authenticate, authorize("company"));

// POST /api/company/jobs
router.post("/jobs", async (req, res, next) => {
    try {
        const { title, description, skills, location, jobType, salaryMin, salaryMax, deadline } = req.body;
        const companyRes = await pool.query("SELECT id FROM companies WHERE user_id=$1", [req.user.id]);
        const companyId = companyRes.rows[0]?.id;
        if (!companyId) return res.status(404).json({ error: "Company profile not found" });

        const { rows } = await pool.query(
            `INSERT INTO jobs (company_id, title, description, skills, location, job_type, salary_min, salary_max, deadline)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
            [companyId, title, description, skills || [], location, jobType, salaryMin, salaryMax, deadline]
        );
        res.status(201).json(rows[0]);
    } catch (err) { next(err); }
});

// GET /api/company/jobs
router.get("/jobs", async (req, res, next) => {
    try {
        const companyRes = await pool.query("SELECT id FROM companies WHERE user_id=$1", [req.user.id]);
        const companyId = companyRes.rows[0]?.id;
        const { rows } = await pool.query(
            `SELECT j.*, COUNT(a.id) AS total_applicants,
         COUNT(a.id) FILTER (WHERE a.status='shortlisted') AS shortlisted,
         COUNT(a.id) FILTER (WHERE a.status='rejected') AS rejected,
         COUNT(a.id) FILTER (WHERE a.status='test_invited') AS test_invited,
         COUNT(a.id) FILTER (WHERE a.status='test_completed') AS test_completed,
         COUNT(a.id) FILTER (WHERE a.status='hired') AS hired
       FROM jobs j LEFT JOIN applications a ON a.job_id = j.id
       WHERE j.company_id=$1 GROUP BY j.id ORDER BY j.created_at DESC`,
            [companyId]
        );
        res.json(rows);
    } catch (err) { next(err); }
});

// GET /api/company/jobs/:jobId
router.get("/jobs/:jobId", async (req, res, next) => {
    try {
        const { rows } = await pool.query("SELECT * FROM jobs WHERE id=$1", [req.params.jobId]);
        if (!rows.length) return res.status(404).json({ error: "Job not found" });
        res.json(rows[0]);
    } catch (err) { next(err); }
});

// PUT /api/company/jobs/:jobId
router.put("/jobs/:jobId", async (req, res, next) => {
    try {
        const { title, description, skills, location, jobType, salaryMin, salaryMax, deadline, isActive } = req.body;
        const { rows } = await pool.query(
            `UPDATE jobs SET title=COALESCE($1,title), description=COALESCE($2,description), skills=COALESCE($3,skills),
         location=COALESCE($4,location), job_type=COALESCE($5,job_type), salary_min=COALESCE($6,salary_min),
         salary_max=COALESCE($7,salary_max), deadline=COALESCE($8,deadline), is_active=COALESCE($9,is_active)
       WHERE id=$10 RETURNING *`,
            [title, description, skills, location, jobType, salaryMin, salaryMax, deadline, isActive, req.params.jobId]
        );
        res.json(rows[0]);
    } catch (err) { next(err); }
});

// DELETE /api/company/jobs/:jobId
router.delete("/jobs/:jobId", async (req, res, next) => {
    try {
        await pool.query("DELETE FROM jobs WHERE id=$1", [req.params.jobId]);
        res.json({ message: "Job deleted" });
    } catch (err) { next(err); }
});

// GET /api/company/applicants/:jobId
router.get("/applicants/:jobId", async (req, res, next) => {
    try {
        const { status } = req.query;
        let query = `
      SELECT a.*, u.name, u.email, c.phone, c.skills AS candidate_skills, c.experience_years,
        ps.tab_switches, ps.window_switches, ps.face_away_count, ps.multiple_faces_count, ps.is_flagged, ps.flag_reasons
      FROM applications a
      JOIN users u ON u.id = a.candidate_id
      JOIN candidates c ON c.user_id = a.candidate_id
      LEFT JOIN proctoring_sessions ps ON ps.application_id = a.id
      WHERE a.job_id=$1`;
        const params = [req.params.jobId];
        if (status) { query += " AND a.status=$2"; params.push(status); }
        query += " ORDER BY a.final_score DESC NULLS LAST";
        const { rows } = await pool.query(query, params);
        res.json(rows);
    } catch (err) { next(err); }
});

// GET /api/company/ranking/:jobId
router.get("/ranking/:jobId", async (req, res, next) => {
    try {
        const { rows } = await pool.query(
            `SELECT a.id, a.candidate_id, a.resume_score, a.test_score, a.final_score, a.status, u.name, u.email, c.experience_years,
              ps.is_flagged, ps.flag_reasons
       FROM applications a
       JOIN users u ON u.id = a.candidate_id
       JOIN candidates c ON c.user_id = a.candidate_id
       LEFT JOIN proctoring_sessions ps ON ps.application_id = a.id
       WHERE a.job_id=$1 AND a.final_score IS NOT NULL ORDER BY a.final_score DESC`,
            [req.params.jobId]
        );
        res.json(rows);
    } catch (err) { next(err); }
});

// PATCH /api/company/applications/:appId/status
router.patch("/applications/:appId/status", async (req, res, next) => {
    try {
        const { status } = req.body;
        const allowed = ["shortlisted", "rejected", "test_invited", "hired"];
        if (!allowed.includes(status)) return res.status(400).json({ error: "Invalid status" });
        const { rows } = await pool.query(
            "UPDATE applications SET status=$1, updated_at=NOW() WHERE id=$2 RETURNING *",
            [status, req.params.appId]
        );
        res.json(rows[0]);
    } catch (err) { next(err); }
});

// GET /api/company/dashboard
router.get("/dashboard", async (req, res, next) => {
    try {
        const companyRes = await pool.query("SELECT id FROM companies WHERE user_id=$1", [req.user.id]);
        const companyId = companyRes.rows[0]?.id;
        const { rows } = await pool.query(
            `SELECT COUNT(DISTINCT j.id) AS total_jobs, COUNT(a.id) AS total_applications,
         COUNT(a.id) FILTER (WHERE a.status='hired') AS total_hired,
         COUNT(a.id) FILTER (WHERE a.status='shortlisted') AS total_shortlisted
       FROM jobs j LEFT JOIN applications a ON a.job_id=j.id WHERE j.company_id=$1`,
            [companyId]
        );
        res.json(rows[0]);
    } catch (err) { next(err); }
});

// GET /api/company/applications/:appId/details
router.get("/applications/:appId/details", async (req, res, next) => {
    try {
        const appId = req.params.appId;
        const appRes = await pool.query(
            `SELECT a.*, u.name, u.email, c.skills as profile_skills, c.experience_years
       FROM applications a JOIN users u ON u.id = a.candidate_id
       JOIN candidates c ON c.user_id = a.candidate_id WHERE a.id = $1`, [appId]
        );
        if (appRes.rows.length === 0) return res.status(404).json({ error: "Application not found" });
        const application = appRes.rows[0];

        const testRes = await pool.query("SELECT * FROM test_sessions WHERE application_id = $1", [appId]);
        const proctorRes = await pool.query("SELECT * FROM proctoring_sessions WHERE application_id = $1", [appId]);

        res.json({
            candidate: { name: application.name, email: application.email, experience: application.experience_years },
            phases: {
                resume_screening: { status: application.resume_score ? "completed" : "pending", score: application.resume_score, feedback: application.ai_resume_feedback },
                technical_test: { status: testRes.rows[0]?.status || "not_started", total_score: testRes.rows[0]?.total_score, details: testRes.rows[0] },
                proctoring: { is_flagged: proctorRes.rows[0]?.is_flagged || false, flags: proctorRes.rows[0]?.flag_reasons || [], violations: { tab_switches: proctorRes.rows[0]?.tab_switches, face_away: proctorRes.rows[0]?.face_away_count } }
            },
            final_score: application.final_score,
            current_status: application.status
        });
    } catch (err) { next(err); }
});

// POST /api/company/jobs/:jobId/test
router.post("/jobs/:jobId/test", async (req, res, next) => {
    try {
        const { jobId } = req.params;
        const { questions, duration_minutes } = req.body;
        const { rows } = await pool.query(
            `INSERT INTO job_tests (job_id, questions, duration_minutes) VALUES ($1, $2, $3)
       ON CONFLICT (job_id) DO UPDATE SET questions=$2, duration_minutes=$3 RETURNING *`,
            [jobId, JSON.stringify(questions), duration_minutes || 60]
        );
        res.status(201).json({ message: "Test created for job", test: rows[0] });
    } catch (err) { next(err); }
});

// POST /api/company/jobs/:jobId/generate-test-ai
router.post("/jobs/:jobId/generate-test-ai", async (req, res, next) => {
    try {
        const { jobId } = req.params;
        const jobRes = await pool.query("SELECT title, description, skills FROM jobs WHERE id=$1", [jobId]);
        const job = jobRes.rows[0];
        const prompt = `Generate a technical test for ${job.title}. Skills: ${job.skills.join(",")}. Return JSON with 5 mcqs and 2 coding questions.`;
        const aiRes = await client.messages.create({
            model: "claude-sonnet-4-20250514",
            max_tokens: 2000,
            messages: [{ role: "user", content: prompt }],
        });
        res.json({ suggested_test: JSON.parse(aiRes.content[0].text) });
    } catch (err) { next(err); }
});

export default router;

