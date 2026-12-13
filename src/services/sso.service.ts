import { eq, lt } from "drizzle-orm";
import { db } from "../db";
import { ssoStates, users } from "../db/schema";
import type { UserRole } from "./auth.service";

/**
 * Login SSO lewat GezyLogin (OAuth2 Authorization Code + PKCE S256).
 *
 * GezyTeach adalah klien PUBLIC — tidak memakai client_secret, dan PKCE
 * S256 wajib (live GezyLogin 1.22.0 menolak PKCE `plain` dan menolak
 * klien public tanpa challenge). Alur lengkap ada di
 * `docs/sso-gezylogin.md` dan panduan integrasi GezyLogin
 * (`docs/integrasi-klien.md` di repo gezysso).
 *
 * PENGECUALIAN (pilot sync Directory, 12 Des 2026): bila
 * GEZYLOGIN_CLIENT_SECRET diisi (Teach dijadikan klien confidential
 * di Panel Admin GezyLogin agar bisa memakai Directory API), secret itu
 * JUGA dikirim pada penukaran authorization code — GezyLogin 1.21.0
 * mewajibkan secret untuk klien confidential. Tanpa secret, klien
 * confidential ditolak invalid_client di grant ini. Secret hanya hidup
 * di server (env VPS), tidak pernah dikirim ke browser dan tidak pernah
 * dicatat di log.
 *
 * Prinsip keamanan di sini:
 * - `state` + PKCE `code_verifier` dibuat acak per login dan disimpan
 *   di tabel `sso_states` (server, SQLite lokal) — bukan di cookie
 *   browser dan bukan di localStorage. Baris dihapus begitu callback
 *   diproses (sekali pakai) dan kedaluwarsa setelah 10 menit.
 * - Authorization code, verifier, dan token TIDAK PERNAH dicatat di log.
 * - Token dari GezyLogin hanya dipakai untuk mengenali pengguna
 *   (userinfo); sesi Teach dibuat ulang dengan `createSession()` yang
 *   sudah ada — tidak ada cookie bersama antar aplikasi.
 */

// ---------------------------------------------------------------------------
// Konfigurasi (env; dibaca tiap kali dipanggil supaya tes bisa menimpa)
// ---------------------------------------------------------------------------

export function ssoConfig() {
  // JANGAN pernah default ke login.pakgun.web.id — host itu sudah tidak
  // ada DNS-nya dan tidak dipakai lagi (pelajaran GezyCBT, 11 Des 2026).
  const baseUrl = (
    process.env.GEZYLOGIN_BASE_URL ?? "https://sso.pakgun.web.id"
  ).replace(/\/$/, "");
  const clientId = process.env.GEZYLOGIN_CLIENT_ID ?? "gezyteach";
  const publicBaseUrl = (
    process.env.GEZYTEACH_PUBLIC_URL ?? "https://teach.pakgun.web.id"
  ).replace(/\/$/, "");
  // redirect_uri harus SAMA PERSIS dengan yang terdaftar di GezyLogin.
  const redirectUri =
    process.env.GEZYLOGIN_REDIRECT_URI ?? `${publicBaseUrl}/auth/callback`;
  // Secret antar-server (opsional): hanya terisi bila Teach dijadikan
  // klien confidential untuk Directory API (pilot sync, 12 Des 2026).
  // Tanpa ini Teach tetap klien public dan SSO jalan seperti biasa.
  const clientSecret = process.env.GEZYLOGIN_CLIENT_SECRET ?? "";
  return { baseUrl, clientId, publicBaseUrl, redirectUri, clientSecret };
}

// ---------------------------------------------------------------------------
// PKCE (murni, tanpa DB — mudah diuji)
// ---------------------------------------------------------------------------

const PKCE_VERIFIER_BYTES = 32; // -> 43 karakter base64url
const STATE_BYTES = 32; // -> 43 karakter base64url

export function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function randomToken(bytes = STATE_BYTES): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return base64url(buf);
}

/** code_verifier acak, 43 karakter (rentang PKCE yang diizinkan: 43–128). */
export function createCodeVerifier(): string {
  return randomToken(PKCE_VERIFIER_BYTES);
}

/** code_challenge = BASE64URL(SHA-256(verifier)), method S256. */
export async function createCodeChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return base64url(new Uint8Array(digest));
}

/** URL authorize GezyLogin untuk satu percobaan login. */
export function buildAuthorizeUrl(opts: {
  baseUrl: string;
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
}): string {
  const url = new URL(`${opts.baseUrl}/oauth/authorize`);
  url.searchParams.set("client_id", opts.clientId);
  url.searchParams.set("redirect_uri", opts.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "openid");
  url.searchParams.set("state", opts.state);
  url.searchParams.set("code_challenge", opts.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

// ---------------------------------------------------------------------------
// Penyimpanan state (tabel sso_states — sekali pakai, 10 menit)
// ---------------------------------------------------------------------------

export const SSO_STATE_TTL_MS = 10 * 60 * 1000; // sama dengan code GezyLogin

export async function saveSsoState(input: {
  state: string;
  codeVerifier: string;
  audience?: string | null;
}): Promise<void> {
  // Bersihkan baris kedaluwarsa supaya tabel tidak menumpuk. Kegagalan
  // membersihkan tidak boleh menggagalkan login — ditelan saja.
  await db
    .delete(ssoStates)
    .where(lt(ssoStates.expiresAt, Date.now()))
    .catch(() => undefined);
  await db.insert(ssoStates).values({
    state: input.state,
    codeVerifier: input.codeVerifier,
    audience: input.audience ?? null,
    expiresAt: Date.now() + SSO_STATE_TTL_MS,
  });
}

/**
 * Ambil + hapus baris state (sekali pakai). Mengembalikan null bila state
 * tidak ada, sudah dipakai, atau kedaluwarsa — pemanggil harus menolak
 * login dalam semua kasus itu.
 */
export async function consumeSsoState(
  state: string,
): Promise<{ codeVerifier: string; audience: string | null } | null> {
  const [row] = await db
    .select()
    .from(ssoStates)
    .where(eq(ssoStates.state, state))
    .limit(1);
  if (row) {
    await db.delete(ssoStates).where(eq(ssoStates.state, state));
  }
  if (!row) return null;
  if (row.expiresAt < Date.now()) return null;
  return { codeVerifier: row.codeVerifier, audience: row.audience };
}

// ---------------------------------------------------------------------------
// Pertukaran code -> token -> userinfo (fetch bisa disuntik untuk tes)
// ---------------------------------------------------------------------------

export type GezyLoginUserinfo = {
  sub: string;
  name: string;
  username: string;
  roles: string[];
  school?: string;
  aud?: string;
  /** Email tidak ada di klaim userinfo GezyLogin 1.22.0 — field ini hanya
   *  dibaca bila suatu saat IdP mengembalikannya; jangan diandalkan. */
  email?: string;
};

export type SsoExchangeError = {
  kind:
    | "invalid_grant"
    | "invalid_client"
    | "access_denied"
    | "bad_response"
    | "network";
  /** Pesan aman untuk ditampilkan ke pengguna (tanpa stack trace). */
  message: string;
};

function idpErrorMessage(code: string | undefined, fallback: string): string {
  switch (code) {
    case "invalid_grant":
      return "Kode login dari GezyLogin sudah tidak berlaku (mungkin sudah dipakai atau kedaluwarsa). Silakan coba masuk lagi.";
    case "invalid_client":
      return "GezyLogin menolak aplikasi ini (client tidak dikenal). Hubungi admin GezyTeach.";
    case "access_denied":
      return "Peran akun GezyLogin Anda tidak diizinkan memakai GezyTeach. Hubungi admin bila Anda merasa seharusnya punya akses.";
    default:
      return fallback;
  }
}

export async function exchangeCodeForUserinfo(opts: {
  baseUrl: string;
  clientId: string;
  redirectUri: string;
  code: string;
  codeVerifier: string;
  /** Secret klien bila Teach berstatus confidential (lihat ssoConfig). */
  clientSecret?: string;
  fetchFn?: typeof fetch;
}): Promise<
  { ok: true; userinfo: GezyLoginUserinfo } | { ok: false; error: SsoExchangeError }
> {
  const fetchFn = opts.fetchFn ?? fetch;

  let tokenRes: Response;
  try {
    tokenRes = await fetchFn(`${opts.baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code: opts.code,
        client_id: opts.clientId,
        redirect_uri: opts.redirectUri,
        code_verifier: opts.codeVerifier,
        // Klien confidential WAJIB mengirim secret di grant ini; klien
        // public tidak mengirim apa-apa (field dihilangkan).
        ...(opts.clientSecret ? { client_secret: opts.clientSecret } : {}),
      }),
    });
  } catch {
    return {
      ok: false,
      error: {
        kind: "network",
        message:
          "GezyLogin tidak bisa dihubungi. Periksa koneksi, lalu coba lagi.",
      },
    };
  }

  let tokenJson: any = null;
  try {
    tokenJson = await tokenRes.json();
  } catch {
    tokenJson = null;
  }
  if (!tokenRes.ok || !tokenJson?.access_token) {
    const code = tokenJson?.error as string | undefined;
    return {
      ok: false,
      error: {
        kind:
          code === "invalid_grant"
            ? "invalid_grant"
            : code === "invalid_client"
              ? "invalid_client"
              : "bad_response",
        message: idpErrorMessage(
          code,
          "GezyLogin menolak pertukaran kode login. Silakan coba masuk lagi.",
        ),
      },
    };
  }

  let userRes: Response;
  try {
    userRes = await fetchFn(`${opts.baseUrl}/oauth/userinfo`, {
      headers: { Authorization: `Bearer ${tokenJson.access_token}` },
    });
  } catch {
    return {
      ok: false,
      error: {
        kind: "network",
        message:
          "GezyLogin tidak bisa dihubungi. Periksa koneksi, lalu coba lagi.",
      },
    };
  }

  let userinfo: any = null;
  try {
    userinfo = await userRes.json();
  } catch {
    userinfo = null;
  }
  if (!userRes.ok || !userinfo?.username) {
    return {
      ok: false,
      error: {
        kind: "bad_response",
        message:
          "GezyLogin tidak mengembalikan data pengguna. Silakan coba masuk lagi.",
      },
    };
  }

  // Sejak 1.21.0, aud token harus sama dengan client_id sendiri — tolak
  // token yang diterbitkan untuk aplikasi lain.
  if (userinfo.aud && userinfo.aud !== opts.clientId) {
    return {
      ok: false,
      error: {
        kind: "bad_response",
        message:
          "Token GezyLogin bukan untuk GezyTeach. Silakan coba masuk lagi.",
      },
    };
  }

  return {
    ok: true,
    userinfo: {
      sub: String(userinfo.sub ?? ""),
      name: String(userinfo.name ?? ""),
      username: String(userinfo.username ?? ""),
      roles: Array.isArray(userinfo.roles) ? userinfo.roles.map(String) : [],
      school: userinfo.school ? String(userinfo.school) : undefined,
      aud: userinfo.aud ? String(userinfo.aud) : undefined,
      email: userinfo.email ? String(userinfo.email) : undefined,
    },
  };
}

// ---------------------------------------------------------------------------
// Pemetaan pengguna GezyLogin -> pengguna Teach
// ---------------------------------------------------------------------------

/**
 * Peran GezyLogin -> peran Teach. GezyLogin sudah menegakkan
 * allowed_roles (guru, admin, superadmin) di /oauth/authorize, jadi
 * peran lain (mis. murid) secara normal tidak akan sampai ke sini —
 * pemetaan ini pertahanan lapis kedua di sisi Teach.
 * "superadmin" dan "admin" GezyLogin sama-sama menjadi "admin" Teach,
 * karena Teach hanya punya dua peran dan tidak mengenal superadmin.
 */
export function mapGezyLoginRoles(roles: string[]): UserRole | null {
  if (roles.includes("superadmin") || roles.includes("admin")) return "admin";
  if (roles.includes("guru")) return "guru";
  return null;
}

export type TeachUserRow = typeof users.$inferSelect;

/**
 * Cari pengguna Teach dari data userinfo: pertama lewat NIP (username
 * GezyLogin untuk guru adalah NIP, sama dengan users.nip di Teach),
 * lalu lewat email bila userinfo menyediakannya (userinfo GezyLogin
 * 1.22.0 tidak menyertakan email, jadi jalur ini hampir tidak pernah
 * terpakai — NIP adalah kunci utamanya). Tidak ketemu = null.
 */
export async function findTeachUser(
  userinfo: GezyLoginUserinfo,
): Promise<TeachUserRow | null> {
  const nip = userinfo.username.trim();
  if (nip) {
    const byNip = await db.query.users.findFirst({
      where: (u, { eq }) => eq(u.nip, nip),
    });
    if (byNip) return byNip;
  }
  if (userinfo.email) {
    const byEmail = await db.query.users.findFirst({
      where: (u, { eq }) => eq(u.email, userinfo.email!.trim()),
    });
    if (byEmail) return byEmail;
  }
  return null;
}

/**
 * Pembuatan akun otomatis / JIT provisioning (12 Des 2026, atas
 * permintaan Mas Zidan: "satu data" — guru tidak harus didaftarkan
 * dulu di Teach sebelum bisa masuk lewat SSO).
 *
 * Dipanggil hanya SETELAH GezyLogin memastikan identitas (authorize +
 * token + userinfo lolos) dan peran diizinkan (guru/admin/superadmin).
 * Murid dan peran lain sudah ditolak sebelum sampai ke sini.
 *
 * Aturan akun yang dibuat otomatis:
 * - NIP = username GezyLogin; nama = nama dari GezyLogin; peran =
 *   hasil pemetaan peran GezyLogin (sumber kebenaran peran).
 * - Email: pakai email userinfo bila ada; GezyLogin 1.22.0 tidak
 *   menyertakan email, jadi dipakai penanda `<nip>@sso.gezyteach.invalid`
 *   (domain .invalid memang bukan alamat sungguhan — admin wajib
 *   menggantinya dengan email asli bila Teach perlu mengirim email
 *   ke guru itu). Penanda ini unik per NIP dan tidak akan bentrok.
 * - Kata sandi: hash acak yang tidak bisa ditebak — akun JIT TIDAK
 *   bisa masuk lewat form email + kata sandi sampai admin menetapkan
 *   kata sandi untuknya. Login hanya lewat SSO.
 * - Data khas Teach (mata pelajaran, kelas yang diajar) TETAP harus
 *   diisi admin sesudahnya; SSO tidak bisa mengarang data itu.
 *
 * Mengembalikan akun + apakah akun ini baru dibuat.
 */
export async function findOrProvisionTeachUser(
  userinfo: GezyLoginUserinfo,
  role: UserRole,
): Promise<{ user: TeachUserRow; created: boolean }> {
  // sub GezyLogin = id pengguna pusat, sama dengan directory_user_id
  // yang diisi sync Directory. Disimpan supaya pengalih aplikasi di
  // header bisa meminta daftar aplikasi pengguna ini ke pusat, juga
  // untuk guru yang masuk SSO sebelum sync sempat memetakannya.
  const subId = Number(userinfo.sub);
  const directoryUserId =
    Number.isInteger(subId) && subId > 0 ? subId : null;

  const existing = await findTeachUser(userinfo);
  if (existing) {
    // Hanya isi bila masih kosong: pemetaan sync yang sudah ada tidak
    // ditimpa dari jalur login.
    if (existing.directoryUserId == null && directoryUserId != null) {
      await db
        .update(users)
        .set({ directoryUserId, updatedAt: Date.now() })
        .where(eq(users.id, existing.id));
      return { user: { ...existing, directoryUserId }, created: false };
    }
    return { user: existing, created: false };
  }

  const nip = userinfo.username.trim();
  const name = userinfo.name?.trim() || nip;
  const email = userinfo.email?.trim() || `${nip}@sso.gezyteach.invalid`;
  // Hash acak yang tidak bisa ditebak siapa pun (bukan kata sandi).
  const passwordHash = await Bun.password.hash(
    `sso-jit-tidak-ada-sandi:${crypto.randomUUID()}`,
  );
  const [created] = await db
    .insert(users)
    .values({ name, email, nip, passwordHash, role, directoryUserId })
    .returning();
  if (!created) throw new Error("Gagal membuat akun Teach (JIT)");
  return { user: created, created: true };
}
