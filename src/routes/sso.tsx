import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { setCookie } from "hono/cookie";
import { db } from "../db";
import { users } from "../db/schema";
import { SESSION_COOKIE } from "../middleware/auth";
import { createSession } from "../services/auth.service";
import { logActivity } from "../services/activity-log.service";
import {
  buildAuthorizeUrl,
  consumeSsoState,
  createCodeChallenge,
  createCodeVerifier,
  exchangeCodeForUserinfo,
  findOrProvisionTeachUser,
  mapGezyLoginRoles,
  randomToken,
  saveSsoState,
  ssoConfig,
} from "../services/sso.service";
import { refreshSchoolNameInBackground } from "../services/school-name.service";
import { loginPage } from "./auth";

export const ssoRoutes = new Hono();

/**
 * GET /api/v1/auth/sso/start — titik mulai SSO.
 * Ini URL yang diisi sebagai `sso_start_url` di Panel Admin GezyLogin,
 * supaya kartu GezyTeach di Portal menaut ke sini (ditambah
 * ?audience=staff/participant). Alur HARUS dimulai dari sini, bukan
 * dari Portal langsung ke /oauth/authorize — kalau tidak, callback
 * tiba tanpa `state` dan ditolak.
 */
ssoRoutes.get("/api/v1/auth/sso/start", async (c) => {
  const cfg = ssoConfig();
  const audienceRaw = c.req.query("audience");
  const audience =
    audienceRaw === "participant" ? "participant" : "staff";

  const state = randomToken();
  const codeVerifier = createCodeVerifier();
  const codeChallenge = await createCodeChallenge(codeVerifier);
  await saveSsoState({ state, codeVerifier, audience });

  return c.redirect(
    buildAuthorizeUrl({
      baseUrl: cfg.baseUrl,
      clientId: cfg.clientId,
      redirectUri: cfg.redirectUri,
      state,
      codeChallenge,
    }),
  );
});

/**
 * GET /auth/callback — GezyLogin mengarahkan pengguna ke sini setelah
 * halaman persetujuan, dengan ?code=…&state=…. redirect_uri ini harus
 * sama persis dengan yang terdaftar di GezyLogin.
 */
ssoRoutes.get("/auth/callback", async (c) => {
  const cfg = ssoConfig();
  const q = c.req.query();

  // GezyLogin menolak di pihaknya (mis. peran tidak diizinkan -> 403
  // di authorize, lalu kembali dengan error): tampilkan pesannya.
  if (q.error) {
    const message =
      q.error === "access_denied"
        ? "Peran akun GezyLogin Anda tidak diizinkan memakai GezyTeach. Hubungi admin bila Anda merasa seharusnya punya akses."
        : "Login lewat GezyLogin dibatalkan atau ditolak. Silakan coba lagi atau masuk dengan email.";
    return c.html(loginPage({ ssoError: message }), 403);
  }

  const code = q.code;
  const state = q.state;
  if (!code || !state) {
    return c.html(
      loginPage({
        ssoError:
          "Tautan kembali dari GezyLogin tidak lengkap (tidak ada kode login). Silakan coba masuk lagi lewat GezyLogin.",
      }),
      400,
    );
  }

  // State harus sama persis dengan yang dibuat di /sso/start, sekali
  // pakai, dan belum kedaluwarsa. Beda/tidak ada = tolak, jangan buat sesi.
  const saved = await consumeSsoState(state);
  if (!saved) {
    return c.html(
      loginPage({
        ssoError:
          "Sesi login SSO tidak ditemukan atau sudah kedaluwarsa. Silakan coba masuk lagi lewat GezyLogin.",
      }),
      400,
    );
  }

  const exchanged = await exchangeCodeForUserinfo({
    baseUrl: cfg.baseUrl,
    clientId: cfg.clientId,
    redirectUri: cfg.redirectUri,
    code,
    codeVerifier: saved.codeVerifier,
    clientSecret: cfg.clientSecret || undefined,
  });
  if (!exchanged.ok) {
    return c.html(loginPage({ ssoError: exchanged.error.message }), 400);
  }
  const userinfo = exchanged.userinfo;

  // Peran: superadmin/admin GezyLogin -> admin Teach; guru -> guru.
  // Peran lain (mis. murid) ditolak — GezyLogin sudah menegakkan
  // allowed_roles, ini pertahanan lapis kedua di sisi Teach.
  const mappedRole = mapGezyLoginRoles(userinfo.roles);
  if (!mappedRole) {
    return c.html(
      loginPage({
        ssoError: `Peran akun GezyLogin Anda (${userinfo.roles.join(", ") || "tanpa peran"}) tidak diizinkan memakai GezyTeach. Hubungi admin bila Anda merasa seharusnya punya akses.`,
      }),
      403,
    );
  }

  // Cocokkan ke pengguna Teach lewat NIP (username GezyLogin guru
  // adalah NIP), lalu email bila ada. Belum ada akunnya? Akun Teach
  // dibuat otomatis dari data GezyLogin (JIT provisioning, 12 Des
  // 2026) — guru tidak harus didaftarkan dulu di Teach. Peran dan
  // identitas sudah dipastikan GezyLogin sebelum sampai ke sini.
  const { user: localUser, created: jitCreated } =
    await findOrProvisionTeachUser(userinfo, mappedRole);

  // Akun nonaktif di pusat (ditandai sync Directory) tidak boleh masuk
  // lewat SSO — sama seperti login email + kata sandi (auth.service).
  if (localUser.directoryStatus === "nonaktif") {
    await logActivity({
      userId: localUser.id,
      userName: localUser.name,
      userRole: mappedRole,
      action: "login_gagal",
      detail: `SSO GezyLogin ditolak: akun nonaktif di GezyLogin (NIP ${userinfo.username})`,
    });
    return c.html(
      loginPage({
        ssoError:
          "Akun ini nonaktif di GezyLogin. Hubungi admin sekolah.",
      }),
      403,
    );
  }
  if (jitCreated) {
    await logActivity({
      userId: localUser.id,
      userName: localUser.name,
      userRole: mappedRole,
      action: "login",
      detail: `Akun Teach dibuat otomatis dari GezyLogin (SSO) untuk NIP ${userinfo.username}`,
    });
  }

  // Peran di Teach mengikuti GezyLogin (sumber kebenaran peran).
  // Nama/email lokal TIDAK ditimpa dari userinfo: userinfo GezyLogin
  // tidak menyertakan email, dan nama di Teach adalah data lokal
  // yang dikelola admin — menimpanya bisa merusak data yang sudah
  // dipakai di jurnal/absensi/nilai.
  if (localUser.role !== mappedRole) {
    await db
      .update(users)
      .set({ role: mappedRole, updatedAt: Date.now() })
      .where(eq(users.id, localUser.id));
  }

  const session = await createSession(localUser.id);
  refreshSchoolNameInBackground({ force: true });

  await logActivity({
    userId: localUser.id,
    userName: localUser.name,
    userRole: mappedRole,
    action: "login",
    detail: "Masuk lewat GezyLogin (SSO)",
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
