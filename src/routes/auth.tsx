import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { Alert } from "../components/Alert";
import { FormInput } from "../components/FormInput";
import { Layout } from "../components/Layout";
import { SESSION_COOKIE } from "../middleware/auth";
import {
  createSession,
  destroySession,
  getSessionUser,
  verifyCredentials,
} from "../services/auth.service";
import { logActivity, logForUser } from "../services/activity-log.service";
import {
  getDisplaySchoolName,
  refreshSchoolNameInBackground,
} from "../services/school-name.service";

export const authRoutes = new Hono();

/**
 * Halaman login (dipakai GET /login, POST /login yang gagal, dan
 * callback SSO yang gagal). Login lama email+password tetap tampil
 * di bawah tombol SSO — SSO hanya jalan pintas, bukan pengganti.
 */
export function loginPage(opts: {
  email?: string;
  error?: string;
  ssoError?: string;
  restored?: boolean;
}) {
  return (
    <Layout title="Masuk">
      <div class="gt-card w-full max-w-sm shadow-sm p-6">
        <h1 class="gt-accent-text text-xl font-semibold mb-1">GezyTeach</h1>
        <p class="gt-muted text-sm mb-1">{getDisplaySchoolName()}</p>
        {opts.restored && (
          <Alert variant="success">
            Data berhasil dipulihkan. Silakan masuk dengan akun dari berkas
            backup.
          </Alert>
        )}
        {opts.ssoError && <Alert variant="error">{opts.ssoError}</Alert>}
        {opts.error && <Alert variant="error">{opts.error}</Alert>}
        <p class="gt-muted text-sm mb-6">Masuk untuk mengelola kelas Anda</p>
        <a
          href="/api/v1/auth/sso/start"
          class="gt-btn-secondary w-full py-2.5 transition flex items-center justify-center gap-2"
        >
          Masuk dengan GezyLogin
        </a>
        <div class="flex items-center gap-3 my-4">
          <span
            class="flex-1 h-px"
            style="background: rgb(var(--gt-border) / 0.6)"
          />
          <span class="gt-muted text-xs">atau masuk dengan email</span>
          <span
            class="flex-1 h-px"
            style="background: rgb(var(--gt-border) / 0.6)"
          />
        </div>
        <form method="post" action="/login">
          <FormInput
            label="Email"
            name="email"
            type="email"
            value={opts.email}
            required
            autofocus
          />
          <FormInput
            label="Password"
            name="password"
            type="password"
            required
          />
          <button type="submit" class="gt-btn-primary w-full py-2.5 transition">
            Masuk
          </button>
        </form>
      </div>
    </Layout>
  );
}

authRoutes.get("/login", (c) => {
  const restored = c.req.query("restored") === "1";
  const ssoError = c.req.query("sso_error") || undefined;
  return c.html(loginPage({ restored, ssoError }));
});

authRoutes.post("/login", async (c) => {
  const body = await c.req.parseBody();
  const email = String(body.email ?? "");
  const password = String(body.password ?? "");

  const user = await verifyCredentials(email, password);

  if (!user) {
    await logActivity({
      userId: null,
      userName: email || "(email kosong)",
      userRole: null,
      action: "login_gagal",
      detail: `Gagal masuk dengan email ${email || "(email kosong)"}`,
    });
    return c.html(
      loginPage({ email, error: "Email atau password salah." }),
      401,
    );
  }

  const session = await createSession(user.id);
  // Login berhasil: segarkan nama sekolah pusat di latar belakang.
  refreshSchoolNameInBackground({ force: true });

  await logActivity({
    userId: user.id,
    userName: user.name,
    userRole: user.role,
    action: "login",
    detail: "Masuk ke aplikasi",
  });

  setCookie(c, SESSION_COOKIE, session.id, {
    httpOnly: true,
    sameSite: "Lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    expires: new Date(session.expiresAt),
  });

  return c.redirect("/app");
});

authRoutes.post("/logout", async (c) => {
  const sessionId = getCookie(c, SESSION_COOKIE);
  const actor = await getSessionUser(sessionId);
  await destroySession(sessionId);
  if (actor) {
    await logForUser(actor, "logout", "Keluar dari aplikasi");
  }
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
  return c.redirect("/login");
});
