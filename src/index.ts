import { Hono } from "hono";
import { serveStatic } from "hono/bun";
import { requireAdmin, requireAuth } from "./middleware/auth";
import { requireStudentAuth } from "./middleware/student-auth";
import { activityLogRoutes } from "./routes/activity-log.tsx";
import { appSwitcherRoutes } from "./routes/app-switcher";
import { backupRoutes } from "./routes/backup.tsx";
import { adminRoutes } from "./routes/admin.tsx";
import { attendanceRoutes } from "./routes/attendance.tsx";
import { attendanceReportRoutes } from "./routes/attendance-report.tsx";
import { attendanceRecapRoutes } from "./routes/attendance-recap.tsx";
import { authRoutes } from "./routes/auth.tsx";
import { dashboardRoutes } from "./routes/dashboard.tsx";
import { directoryKnockRoutes } from "./routes/directory-auto-sync";
import { directorySyncRoutes } from "./routes/directory-sync.tsx";
import { journalRoutes } from "./routes/journal.tsx";
import { journalReportRoutes } from "./routes/journal-report.tsx";
import { anecdotalRoutes } from "./routes/anecdotal.tsx";
import { profileRoutes } from "./routes/profile.tsx";
import { resourcesRoutes } from "./routes/resources.tsx";
import { scheduleRoutes } from "./routes/schedule.tsx";
import { schoolRoutes } from "./routes/school.tsx";
import { scoresRoutes } from "./routes/scores.tsx";
import { studentAuthRoutes } from "./routes/student-auth.tsx";
import { studentPortalRoutes } from "./routes/student-portal.tsx";
import { studentsRoutes } from "./routes/students.tsx";
import { ssoRoutes } from "./routes/sso.tsx";
import { startAutoSyncScheduler } from "./services/directory-auto-sync.service";
import {
  ensureSchoolNameLoaded,
  refreshSchoolNameInBackground,
} from "./services/school-name.service";

const app = new Hono();

// Identitas sekolah pusat GezyLogin (nama + teks footer): muat cache
// persisten sebelum render pertama (supaya header/sidebar/footer
// langsung benar sesudah restart), lalu segarkan berkala di latar
// belakang bila cache basi.
// Anti-gagal di service-nya: pusat/DB bermasalah tidak menahan halaman.
app.use("*", async (c, next) => {
  if (!c.req.path.startsWith("/static/") && !c.req.path.startsWith("/vendor/")) {
    await ensureSchoolNameLoaded();
    refreshSchoolNameInBackground();
  }
  await next();
});

app.use("/static/*", serveStatic({ root: "./src" }));
app.use("/vendor/*", serveStatic({ root: "./public" }));
app.use("/templates/*", serveStatic({ root: "./" }));

app.get("/", (c) => c.redirect("/app"));

app.route("/", authRoutes);

// Rute SSO dipasang SEBELUM app.use("/api/*", requireAuth) di bawah:
// /api/v1/auth/sso/start harus bisa dijangkau tanpa sesi Teach (pengguna
// justru sedang mau login). Kalau dipasang sesudahnya, middleware itu
// akan mengalihkannya ke /login dan SSO tidak pernah jalan.
app.route("/", ssoRoutes);

// Pengalih aplikasi juga sebelum requireAuth /api/*: endpoint ini
// melayani sesi guru DAN siswa, jadi pemeriksaan sesinya sendiri
// (tanpa sesi -> 401, bukan redirect login guru).
app.route("/", appSwitcherRoutes);

// Penerima ketukan webhook GezyLogin juga sebelum requireAuth /api/*:
// pemanggilnya server GezyLogin (tanpa sesi Teach); keamanannya dari
// tanda tangan HMAC bila GEZYLOGIN_WEBHOOK_SECRET diisi, dan ketukan
// hanya sinyal — data tetap ditarik dengan kredensial klien sendiri.
app.route("/", directoryKnockRoutes);

// Penjadwal sinkronisasi otomatis data master (1.4.0): cek versi saat
// mulai + berkala 15 menit + paksa harian 01.00 WIB, semua di latar
// belakang. Mati bila GEZYLOGIN_AUTO_SYNC=0; gerbang awal + saklar
// Otomatis/Manual ada di service-nya.
startAutoSyncScheduler();

app.use("/app/*", requireAuth);
app.use("/api/*", requireAuth);
app.use("/app/admin", requireAdmin);
app.use("/app/admin/*", requireAdmin);
app.use("/api/v1/admin/*", requireAdmin);
app.use("/app/students", requireAdmin);
app.use("/app/students/*", requireAdmin);
app.route("/", dashboardRoutes);
app.route("/", studentsRoutes);
app.route("/", scheduleRoutes);
// Harus dipasang sebelum journalRoutes: route jurnal lama memiliki pola
// `/app/journal/:id`, yang jika lebih dulu akan menganggap "anecdotal" sebagai id.
app.route("/", anecdotalRoutes);
app.route("/", journalRoutes);
app.route("/", journalReportRoutes);
app.route("/", attendanceReportRoutes);
app.route("/", attendanceRoutes);
app.route("/", attendanceRecapRoutes);
app.route("/", scoresRoutes);
app.route("/", resourcesRoutes);
app.route("/", profileRoutes);
app.route("/", adminRoutes);
app.route("/", directorySyncRoutes);
app.route("/", activityLogRoutes);
app.route("/", backupRoutes);
app.route("/", schoolRoutes);

app.route("/", studentAuthRoutes);

app.use("/siswa", requireStudentAuth);
app.use("/siswa/absensi", requireStudentAuth);
app.use("/siswa/nilai", requireStudentAuth);
app.use("/siswa/profil", requireStudentAuth);
app.use("/siswa/profil/*", requireStudentAuth);
app.route("/", studentPortalRoutes);

const port = Number(process.env.PORT ?? 3000);

export default {
  port,
  fetch: app.fetch,
  // Bawaan Bun hanya ~10 detik: request yang lebih lama dari itu
  // koneksinya diputus di tengah jalan. Itulah penyebab Cloudflare 502
  // saat tombol sinkronisasi diklik — sync-nya berhasil di server, tapi
  // browser tidak pernah menerima jawabannya. Sync penuh kini berjalan
  // di latar belakang, dan batas ini dinaikkan sebagai pengaman untuk
  // halaman lain yang sesekali lambat.
  idleTimeout: 120,
};
