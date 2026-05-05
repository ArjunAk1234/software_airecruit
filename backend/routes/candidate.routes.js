import { Router } from "express";
import { pool } from "../config/db.js";
import { authenticate } from "../middleware/auth.middleware.js";
import { authorize } from "../middleware/role.middleware.js";
import multer from "multer";
import path from "path";
import fs from "fs";
import Anthropic from "@anthropic-ai/sdk";

const router = Router();
const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

router.use(authenticate, authorize("candidate"));

// Multer Config
const uploadDir = "./uploads/resumes";
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
const storage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadDir),
    filename: (req, file, cb) => cb(null, `${req.user.id}_${Date.now()}${path.extname(file.originalname)}`),
});
const upload = multer({
    storage,
    fileFilter: (_req, file, cb) => {
        const allowed = [".pdf", ".doc", ".docx"];
        if (allowed.includes(path.extname(file.originalname).toLowerCase())) cb(null, true);
        else cb(new Error("Only PDF/DOC/DOCX allowed"));
    },
    limits: { fileSize: 5 * 1024 * 1024 },
});

// GET /api/candidate/jobs
router.get("/jobs", async (req, res, next) => {
    try {
        const { search, location } = req.query;
        let query = `SELECT j.*, c.company_name, (SELECT COUNT(*) FROM applications a WHERE a.job_id=j.id) AS applicant_count
                 FROM jobs j JOIN companies c ON c.id = j.company_id WHERE j.is_active=true`;
        const params = [];
        if (search) { params.push(`%${search}%`); query += ` AND (j.title ILIKE $${params.length} OR j.description ILIKE $${params.length})`; }
        if (location) { params.push(`%${location}%`); query += ` AND j.location ILIKE $${params.length}`; }
        query += " ORDER BY j.created_at DESC";
        const { rows } = await pool.query(query, params);
        res.json(rows);
    } catch (err) { next(err); }
});

// GET /api/candidate/jobs/:jobId
router.get("/jobs/:jobId", async (req, res, next) => {
    try {
        const { rows } = await pool.query(
            `SELECT j.*, c.company_name FROM jobs j JOIN companies c ON c.id=j.company_id WHERE j.id=$1`, [req.params.jobId]
        );
        if (!rows.length) return res.status(404).json({ error: "Job not found" });
        res.json(rows[0]);
    } catch (err) { next(err); }
});

// POST /api/candidate/apply/:jobId
router.post("/apply/:jobId", async (req, res, next) => {
    try {
        const { coverLetter } = req.body;
        const exists = await pool.query("SELECT id FROM applications WHERE job_id=$1 AND candidate_id=$2", [req.params.jobId, req.user.id]);
        if (exists.rows.length) return res.status(409).json({ error: "Already applied" });
        const { rows } = await pool.query(
            `INSERT INTO applications (job_id, candidate_id, status, cover_letter) VALUES ($1,$2,'applied',$3) RETURNING *`,
            [req.params.jobId, req.user.id, coverLetter]
        );
        res.status(201).json(rows[0]);
    } catch (err) { next(err); }
});

// POST /api/candidate/applications/:appId/resume
router.post("/applications/:appId/resume", upload.single("resume"), async (req, res, next) => {
    try {
        if (!req.file) return res.status(400).json({ error: "No file uploaded" });
        const jobRes = await pool.query(`SELECT j.* FROM jobs j JOIN applications a ON a.job_id=j.id WHERE a.id=$1`, [req.params.appId]);
        const candRes = await pool.query("SELECT * FROM candidates WHERE user_id=$1", [req.user.id]);
        const job = jobRes.rows[0];
        const cand = candRes.rows[0];

        const prompt = `You are an expert ATS screener. Score candidate 0-100 for ${job.title}. Return JSON only.`;
        const aiRes = await client.messages.create({
            model: "claude-sonnet-4-20250514",
            max_tokens: 500,
            messages: [{ role: "user", content: prompt }],
        });
        const aiData = JSON.parse(aiRes.content[0].text);
        const newStatus = aiData.recommendation === "reject" ? "rejected" : "resume_reviewed";

        await pool.query(
            `UPDATE applications SET resume_path=$1, resume_score=$2, ai_resume_feedback=$3, status=$4, updated_at=NOW() WHERE id=$5`,
            [req.file.path, aiData.score, JSON.stringify(aiData), newStatus, req.params.appId]
        );
        res.json({ score: aiData.score, status: newStatus, feedback: aiData });
    } catch (err) { next(err); }
});

// GET /api/candidate/applications
router.get("/applications", async (req, res, next) => {
    try {
        const { rows } = await pool.query(
            `SELECT a.*, j.title AS job_title, j.location, j.job_type, c.company_name
       FROM applications a JOIN jobs j ON j.id=a.job_id JOIN companies c ON c.id=j.company_id
       WHERE a.candidate_id=$1 ORDER BY a.created_at DESC`, [req.user.id]
        );
        res.json(rows);
    } catch (err) { next(err); }
});

// GET /api/candidate/profile
router.get("/profile", async (req, res, next) => {
    try {
        const { rows } = await pool.query(`SELECT u.name, u.email, c.* FROM users u JOIN candidates c ON c.user_id=u.id WHERE u.id=$1`, [req.user.id]);
        res.json(rows[0]);
    } catch (err) { next(err); }
});

// PUT /api/candidate/profile
router.put("/profile", async (req, res, next) => {
    try {
        const { phone, skills, experienceYears, education, linkedinUrl, githubUrl } = req.body;
        const { rows } = await pool.query(
            `UPDATE candidates SET phone=COALESCE($1,phone), skills=COALESCE($2,skills), experience_years=COALESCE($3,experience_years),
         education=COALESCE($4,education), linkedin_url=COALESCE($5,linkedin_url), github_url=COALESCE($6,github_url), updated_at=NOW()
       WHERE user_id=$7 RETURNING *`, [phone, skills, experienceYears, education, linkedinUrl, githubUrl, req.user.id]
        );
        res.json(rows[0]);
    } catch (err) { next(err); }
});

export default router;