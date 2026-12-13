import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import { SESSION_COOKIE } from "../middleware/auth";
import { STUDENT_SESSION_COOKIE } from "../middleware/student-auth";
import { getAppsForSub, portalUrl } from "../services/app-switcher.service";
import { getSessionUser } from "../services/auth.service";
import { getSessionStudent } from "../services/student-auth.service";

export const appSwitcherRoutes = new Hono();

/**
 * GET /api/app-switcher — daftar aplikasi Gezy untuk pengguna yang
 * sedang login, untuk panel pengalih aplikasi di header.
 *
 * Dipasang di index.ts SEBELUM app.use("/api/*", requireAuth) karena
 * endpoint ini melayani dua sesi: guru (gezyteach_session) dan siswa
 * (gezyteach_student_session). Pemeriksaan sesi dilakukan di sini;
 * tanpa sesi -> 401.
 *
 * Server yang menghubungi GezyLogin (token client_credentials +
 * secret dari env); browser hanya menerima daftar aplikasi. Pengguna
 * lokal tanpa sub pusat, atau pusat gagal dihubungi -> apps kosong
 * dan panel hanya menampilkan tautan Portal (fallback: true).
 */
appSwitcherRoutes.get("/api/app-switcher", async (c) => {
  const user = await getSessionUser(getCookie(c, SESSION_COOKIE));
  const student = user
    ? null
    : await getSessionStudent(getCookie(c, STUDENT_SESSION_COOKIE));
  if (!user && !student) {
    return c.json({ error: "Belum login." }, 401);
  }

  const sub = user ? user.directoryUserId : student!.directoryStudentId;
  const apps = await getAppsForSub(sub);

  c.header("Cache-Control", "private, no-store");
  return c.json({
    apps: (apps ?? []).map((app) => ({
      client_id: app.clientId,
      name: app.name,
      icon: app.icon,
      sort_order: app.sortOrder,
      href: app.href,
      sso_ready: app.ssoReady,
      current: app.current,
    })),
    portal_url: portalUrl(),
    fallback: apps == null,
  });
});
