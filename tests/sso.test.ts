/**
 * Tes SSO GezyLogin untuk GezyTeach.
 *
 * - Unit: PKCE S256, state, URL authorize, pemetaan peran (murni).
 * - DB: simpan/ambil state sekali pakai (SQLite sementara).
 * - End-to-end: aplikasi Hono asli + IdP TIRUAN (Bun.serve) yang meniru
 *   endpoint GezyLogin 1.22.0 (authorize/token/userinfo, termasuk
 *   penegakan PKCE S256 dan `aud`). TIDAK menyentuh live
 *   sso.pakgun.web.id dan tidak memakai akun sungguhan.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TEST_NIP_GURU = "198501012010011001";
const TEST_NIP_ADMIN = "199001012020011001";
const TEST_NIP_UNKNOWN = "999999999999999999";

// ---------------------------------------------------------------------------
// Unit: PKCE & pemetaan peran (tanpa DB)
// ---------------------------------------------------------------------------

describe("PKCE (S256)", () => {
  test("challenge RFC 7636: verifier contoh -> challenge yang benar", async () => {
    const { createCodeChallenge } = await import(
      "../src/services/sso.service"
    );
    // Vektor contoh dari RFC 7636 §B.
    const challenge = await createCodeChallenge(
      "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
    );
    expect(challenge).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  test("verifier 43 karakter base64url, challenge 43 karakter base64url", async () => {
    const { createCodeVerifier, createCodeChallenge } = await import(
      "../src/services/sso.service"
    );
    const verifier = createCodeVerifier();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const challenge = await createCodeChallenge(verifier);
    expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(challenge).not.toBe(verifier);
  });

  test("challenge berubah bila verifier berubah", async () => {
    const { createCodeChallenge } = await import(
      "../src/services/sso.service"
    );
    const a = await createCodeChallenge("verifier-aaa");
    const b = await createCodeChallenge("verifier-bbb");
    expect(a).not.toBe(b);
  });
});

describe("URL authorize & pemetaan peran", () => {
  test("authorize memakai S256 (bukan plain) + parameter lengkap", async () => {
    const { buildAuthorizeUrl, randomToken } = await import(
      "../src/services/sso.service"
    );
    const url = new URL(
      buildAuthorizeUrl({
        baseUrl: "https://sso.pakgun.web.id",
        clientId: "gezyteach",
        redirectUri: "https://teach.gezytech.web.id/auth/callback",
        state: randomToken(),
        codeChallenge: "tantangan-contoh",
      }),
    );
    expect(url.origin).toBe("https://sso.pakgun.web.id");
    expect(url.pathname).toBe("/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBe("gezyteach");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://teach.gezytech.web.id/auth/callback",
    );
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("scope")).toBe("openid");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("state")?.length).toBeGreaterThanOrEqual(32);
  });

  test("state acak dan tidak berulang", async () => {
    const { randomToken } = await import("../src/services/sso.service");
    const seen = new Set([randomToken(), randomToken(), randomToken()]);
    expect(seen.size).toBe(3);
  });

  test("superadmin/admin GezyLogin -> admin Teach; guru -> guru", async () => {
    const { mapGezyLoginRoles } = await import("../src/services/sso.service");
    expect(mapGezyLoginRoles(["superadmin"])).toBe("admin");
    expect(mapGezyLoginRoles(["admin"])).toBe("admin");
    expect(mapGezyLoginRoles(["guru", "admin"])).toBe("admin");
    expect(mapGezyLoginRoles(["guru"])).toBe("guru");
  });

  test("murid / ortu / tanpa peran -> ditolak (null)", async () => {
    const { mapGezyLoginRoles } = await import("../src/services/sso.service");
    expect(mapGezyLoginRoles(["murid"])).toBeNull();
    expect(mapGezyLoginRoles(["ortu"])).toBeNull();
    expect(mapGezyLoginRoles([])).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// DB sementara + IdP tiruan + aplikasi asli
// ---------------------------------------------------------------------------

const tmpDir = mkdtempSync(join(tmpdir(), "gezyteach-sso-test-"));
const testDbPath = join(tmpDir, "test.db");

let appFetch: (req: Request) => Response | Promise<Response>;
let mockBaseUrl: string;
let mockServer: ReturnType<typeof Bun.serve>;
let db: any;
let sso: typeof import("../src/services/sso.service");

/** Profil userinfo yang akan dikembalikan IdP tiruan untuk login berikutnya. */
let mockProfile = {
  sub: "1",
  name: "Guru Uji",
  username: TEST_NIP_GURU,
  roles: ["guru"],
};

function sha256Base64url(input: string): string {
  const hash = new Bun.CryptoHasher("sha256").update(input).digest();
  return Buffer.from(hash)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

beforeAll(async () => {
  process.env.DATABASE_URL = testDbPath;
  process.env.GEZYLOGIN_CLIENT_ID = "gezyteach";
  process.env.GEZYLOGIN_REDIRECT_URI = "http://localhost/auth/callback";
  process.env.GEZYTEACH_PUBLIC_URL = "http://localhost";

  // IdP tiruan: meniru GezyLogin 1.22.0 (authorize/token/userinfo).
  const codes = new Map<
    string,
    { challenge: string; redirectUri: string; used: boolean }
  >();
  mockServer = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/oauth/authorize") {
        const clientId = url.searchParams.get("client_id");
        const redirectUri = url.searchParams.get("redirect_uri");
        const challenge = url.searchParams.get("code_challenge");
        const method = url.searchParams.get("code_challenge_method");
        if (clientId !== "gezyteach")
          return Response.json({ error: "invalid_client" }, { status: 400 });
        if (redirectUri !== "http://localhost/auth/callback")
          return Response.json({ error: "invalid_request" }, { status: 400 });
        // Penegakan 1.21.0: klien public wajib PKCE S256; plain ditolak.
        if (!challenge || method !== "S256")
          return Response.json(
            { error: "invalid_request", error_description: "PKCE S256 wajib" },
            { status: 400 },
          );
        const code = `mock-code-${Math.random().toString(36).slice(2)}`;
        codes.set(code, { challenge, redirectUri, used: false });
        const back = new URL(redirectUri);
        back.searchParams.set("code", code);
        const state = url.searchParams.get("state");
        if (state) back.searchParams.set("state", state);
        return Response.redirect(back.toString(), 302);
      }
      if (url.pathname === "/oauth/token" && req.method === "POST") {
        const body: any = await req.json().catch(() => ({}));
        const rec = codes.get(body.code);
        if (!rec || rec.used)
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        if (body.client_id !== "gezyteach")
          return Response.json({ error: "invalid_client" }, { status: 401 });
        if (
          !body.code_verifier ||
          sha256Base64url(body.code_verifier) !== rec.challenge
        )
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        if (body.redirect_uri !== rec.redirectUri)
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        rec.used = true;
        return Response.json({
          access_token: `mock-access-${body.code}`,
          id_token: `mock-id-${body.code}`,
          refresh_token: `mock-refresh-${body.code}`,
          token_type: "Bearer",
          expires_in: 900,
        });
      }
      if (url.pathname === "/oauth/userinfo") {
        const auth = req.headers.get("Authorization") ?? "";
        const token = auth.replace("Bearer ", "");
        if (!token.startsWith("mock-access-"))
          return Response.json({ error: "invalid_token" }, { status: 401 });
        return Response.json({ ...mockProfile, aud: "gezyteach" });
      }
      return new Response("tidak ditemukan", { status: 404 });
    },
  });
  mockBaseUrl = `http://127.0.0.1:${mockServer.port}`;
  process.env.GEZYLOGIN_BASE_URL = mockBaseUrl;

  const dbMod = await import("../src/db/index");
  db = dbMod.db;
  const { migrate } = await import("drizzle-orm/bun-sqlite/migrator");
  migrate(db, {
    migrationsFolder: new URL("../src/db/migrations", import.meta.url)
      .pathname,
  });

  sso = await import("../src/services/sso.service");

  // Pengguna Teach untuk uji: guru + admin (NIP cocok dengan userinfo).
  const { users } = await import("../src/db/schema");
  const hash = await Bun.password.hash("password-uji-123");
  await db.insert(users).values([
    {
      name: "Guru Uji",
      email: "guru.uji@gezyteach.local",
      nip: TEST_NIP_GURU,
      passwordHash: hash,
      role: "guru",
    },
    {
      name: "Admin Uji",
      email: "admin.uji@gezyteach.local",
      nip: TEST_NIP_ADMIN,
      passwordHash: hash,
      role: "guru", // sengaja guru: SSO harus menaikkannya jadi admin
    },
  ]);

  const appMod = await import("../src/index");
  appFetch = appMod.default.fetch;
});

afterAll(() => {
  mockServer?.stop();
});

/** Jalankan satu alur SSO penuh lewat app.fetch; kembalikan respons callback. */
async function runSsoFlow(profile: typeof mockProfile) {
  mockProfile = profile;
  const start = await appFetch(
    new Request("http://localhost/api/v1/auth/sso/start?audience=staff", {
      redirect: "manual",
    }),
  );
  expect(start.status).toBe(302);
  const authorizeUrl = start.headers.get("Location") ?? "";
  expect(authorizeUrl.startsWith(mockBaseUrl + "/oauth/authorize")).toBe(
    true,
  );
  // IdP tiruan: setujui -> redirect ke callback Teach.
  const authz = await fetch(authorizeUrl, { redirect: "manual" });
  expect(authz.status).toBe(302);
  const callbackUrl = authz.headers.get("Location") ?? "";
  expect(callbackUrl.startsWith("http://localhost/auth/callback")).toBe(true);
  return appFetch(new Request(callbackUrl, { redirect: "manual" }));
}

describe("state sekali pakai (DB)", () => {
  test("disimpan lalu terambil sekali; kedua kali null", async () => {
    const state = "state-uji-sekali-pakai";
    await sso.saveSsoState({ state, codeVerifier: "verifier-uji", audience: "staff" });
    const first = await sso.consumeSsoState(state);
    expect(first?.codeVerifier).toBe("verifier-uji");
    const second = await sso.consumeSsoState(state);
    expect(second).toBeNull();
  });

  test("state yang tidak pernah dibuat -> null", async () => {
    expect(await sso.consumeSsoState("state-tidak-ada")).toBeNull();
  });
});

describe("end-to-end dengan IdP tiruan", () => {
  test("guru: Portal -> start -> authorize -> callback -> /app + sesi", async () => {
    const cb = await runSsoFlow({
      sub: "10",
      name: "Guru Uji",
      username: TEST_NIP_GURU,
      roles: ["guru"],
    });
    expect(cb.status).toBe(302);
    expect(cb.headers.get("Location")).toBe("/app");
    const cookie = cb.headers.get("Set-Cookie") ?? "";
    expect(cookie).toContain("gezyteach_session=");
    expect(cookie).toContain("HttpOnly");

    const dash = await appFetch(
      new Request("http://localhost/app", {
        headers: { Cookie: cookie.split(";")[0] ?? "" },
      }),
    );
    expect(dash.status).toBe(200);
    const html = await dash.text();
    expect(html).toContain("Guru Uji");
  });

  test("admin GezyLogin: peran Teach lokal naik guru -> admin", async () => {
    const cb = await runSsoFlow({
      sub: "11",
      name: "Admin Uji",
      username: TEST_NIP_ADMIN,
      roles: ["superadmin"],
    });
    expect(cb.status).toBe(302);
    expect(cb.headers.get("Location")).toBe("/app");
    const { users } = await import("../src/db/schema");
    const { eq } = await import("drizzle-orm");
    const [row] = await db
      .select()
      .from(users)
      .where(eq(users.nip, TEST_NIP_ADMIN))
      .limit(1);
    expect(row.role).toBe("admin");
  });

  test("state dicuri/diubah di callback -> ditolak, tanpa sesi", async () => {
    mockProfile = {
      sub: "10",
      name: "Guru Uji",
      username: TEST_NIP_GURU,
      roles: ["guru"],
    };
    const start = await appFetch(
      new Request("http://localhost/api/v1/auth/sso/start", {
        redirect: "manual",
      }),
    );
    const authorizeUrl = new URL(start.headers.get("Location") ?? "");
    const authz = await fetch(authorizeUrl.toString(), {
      redirect: "manual",
    });
    const callbackUrl = new URL(authz.headers.get("Location") ?? "");
    callbackUrl.searchParams.set("state", "state-palsu-yang-tidak-ada");
    const cb = await appFetch(
      new Request(callbackUrl.toString(), { redirect: "manual" }),
    );
    expect(cb.status).toBe(400);
    expect(cb.headers.get("Set-Cookie")).toBeNull();
    expect(await cb.text()).toContain("tidak ditemukan atau sudah kedaluwarsa");
  });

  test("NIP belum ada di Teach -> akun dibuat otomatis (JIT), langsung masuk", async () => {
    const cb = await runSsoFlow({
      sub: "99",
      name: "Orang Baru",
      username: TEST_NIP_UNKNOWN,
      roles: ["guru"],
    });
    expect(cb.status).toBe(302);
    expect(cb.headers.get("Location")).toBe("/app");
    expect(cb.headers.get("Set-Cookie") ?? "").toContain("gezyteach_session=");
    const { users } = await import("../src/db/schema");
    const { eq } = await import("drizzle-orm");
    const [row] = await db
      .select()
      .from(users)
      .where(eq(users.nip, TEST_NIP_UNKNOWN));
    expect(row).toBeDefined();
    expect(row.name).toBe("Orang Baru");
    expect(row.role).toBe("guru");
    // Email penanda (userinfo GezyLogin tidak menyertakan email).
    expect(row.email).toBe(`${TEST_NIP_UNKNOWN}@sso.gezyteach.invalid`);
  });

  test("akun JIT tidak bisa masuk lewat email + kata sandi", async () => {
    const body = new URLSearchParams({
      email: `${TEST_NIP_UNKNOWN}@sso.gezyteach.invalid`,
      password: "apa-saja",
    });
    const res = await appFetch(
      new Request("http://localhost/login", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
        redirect: "manual",
      }),
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("Set-Cookie")).toBeNull();
  });

  test("peran murid -> ditolak 403", async () => {
    const cb = await runSsoFlow({
      sub: "100",
      name: "Murid",
      username: "2026001",
      roles: ["murid"],
    });
    expect(cb.status).toBe(403);
    expect(cb.headers.get("Set-Cookie")).toBeNull();
    expect(await cb.text()).toContain("tidak diizinkan memakai GezyTeach");
  });

  test("IdP tiruan menolak PKCE plain (meniru penegakan live 1.22.0)", async () => {
    const url = new URL(mockBaseUrl + "/oauth/authorize");
    url.searchParams.set("client_id", "gezyteach");
    url.searchParams.set("redirect_uri", "http://localhost/auth/callback");
    url.searchParams.set("response_type", "code");
    url.searchParams.set("code_challenge", "apa-saja");
    url.searchParams.set("code_challenge_method", "plain");
    const res = await fetch(url.toString(), { redirect: "manual" });
    expect(res.status).toBe(400);
  });
});

describe("login lama tetap jalan", () => {
  test("GET /login menampilkan tombol SSO + form email", async () => {
    const res = await appFetch(new Request("http://localhost/login"));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Masuk dengan GezyLogin");
    expect(html).toContain("/api/v1/auth/sso/start");
    expect(html).toContain("atau masuk dengan email");
  });

  test("POST /login email+password benar -> sesi + redirect /app", async () => {
    const body = new URLSearchParams({
      email: "guru.uji@gezyteach.local",
      password: "password-uji-123",
    });
    const res = await appFetch(
      new Request("http://localhost/login", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
        redirect: "manual",
      }),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/app");
    expect(res.headers.get("Set-Cookie") ?? "").toContain(
      "gezyteach_session=",
    );
  });

  test("POST /login password salah -> 401, tanpa sesi", async () => {
    const body = new URLSearchParams({
      email: "guru.uji@gezyteach.local",
      password: "salah",
    });
    const res = await appFetch(
      new Request("http://localhost/login", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
        redirect: "manual",
      }),
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("Set-Cookie")).toBeNull();
  });

  test("/api/v1/auth/sso/start bisa dijangkau tanpa sesi (tidak dilempar ke /login)", async () => {
    const res = await appFetch(
      new Request("http://localhost/api/v1/auth/sso/start", {
        redirect: "manual",
      }),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("Location") ?? "").toContain("/oauth/authorize");
  });
});
