// ============================================================
//  server.js  –  Entry point
// ============================================================
import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import { createServer } from "http";
import { Server as IOServer } from "socket.io";

import authRoutes from "./routes/auth.routes.js";
import companyRoutes from "./routes/company.routes.js";
import candidateRoutes from "./routes/candidate.routes.js";
import testRoutes from "./routes/test.routes.js";
import { errorHandler } from "./middleware/error.middleware.js";
import { pool } from "./config/db.js";
import { runMigrations } from "./config/migrations.js";

dotenv.config();

const app = express();
const httpServer = createServer(app);

// ── Socket.IO (proctoring events) ──────────────────────────
export const io = new IOServer(httpServer, {
  cors: { origin: "*" },
});

io.on("connection", (socket) => {
  console.log("Proctor socket connected:", socket.id);

  // Candidate emits these during a test session
  socket.on("join_test", ({ applicationId, candidateId }) => {
    socket.join(`test_${applicationId}`);
    console.log(`Candidate ${candidateId} joined test room for app ${applicationId}`);
  });

  socket.on("disconnect", () => {
    console.log("Socket disconnected:", socket.id);
  });
});

// ── Global Middleware ───────────────────────────────────────
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ── Routes ─────────────────────────────────────────────────
app.use("/auth", authRoutes);
app.use("/company", companyRoutes);
app.use("/candidate", candidateRoutes);
app.use("/test", testRoutes);

// ── Health check ───────────────────────────────────────────
app.get("/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ status: "ok", db: "connected" });
  } catch {
    res.status(500).json({ status: "error", db: "disconnected" });
  }
});

// ── Error handler (last) ───────────────────────────────────
app.use(errorHandler);

// ── Start ──────────────────────────────────────────────────
const PORT = process.env.PORT || 8006;

(async () => {
  await runMigrations();
  httpServer.listen(PORT, () =>
    console.log(`🚀  Server running on http://localhost:${PORT}`)
  );
})();