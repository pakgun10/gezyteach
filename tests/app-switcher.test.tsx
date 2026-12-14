/**
 * Tes pengalih aplikasi Gezy di header (1.1.0).
 *
 * - Unit: normalisasi respons pusat (array langsung / {apps:[...]}),
 *   urutan sort_order, aplikasi sekarang, baris rusak dibuang.
 * - Service: token client_credentials scope directory:read pola sync,
 *   GET /api/directory/users/:sub/apps, cache per pengguna, fallback
 *   null (tanpa sub / tanpa secret / pusat gagal). Fetch disuntik,
 *   tidak menyentuh live sso.pakgun.web.id.
 * - Render: tombol grid aria-label "Aplikasi" + tautan Portal fallback
 *   di Layout guru & StudentLayout, versi footer = package.json.
 * - Endpoint: /api/app-switcher dengan sesi guru (sub terpetakan ->
 *   daftar; lokal tanpa sub -> fallback Portal) dan tanpa sesi -> 401.
 *   Pusat ditiru Bun.serve lokal.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const APPS_FROM_CENTER = [
  {
    client_id: "gezycbt",
    name: "GezyCBT",
    icon: "📝",
    sort_order: 2,
    href: "https://cbt.pakgun.web.id/api/v1/auth/sso/start",
    sso_ready: true,
  },
  {
    client_id: "gezyteach",
    name: "GezyTeach",
    icon: "https://teach.pakgun.web.id/icon.png",
    sort_order: 1,
    href: "https://teach.pakgun.web.id/api/v1/auth/sso/start",
    sso_ready: 1,
  },
  {
    client_id: "gezyteach", // ganda: harus dibuang
    name: "GezyTeach Duplikat",
    icon: null,
    sort_order: 0,
    href: "https://teach.pakgun.web.id/",
    sso_ready: true,
  },
  {
    client_id: "rusak",
    name: "Href Jahat",
    icon: null,
    sort_order: 0,
    href: "javascript:alert(1)",
    sso_ready: false,
  },
  { client_id: "", name: "Tanpa ID", href: "https://x.example.id/" },
];

describe("parseAppsResponse (defensif)", () => {
  test("array langsung: urut sort_order, current ditandai, rusak/ganda dibuang", async () => {
    const { parseAppsResponse } = await import(
      "../src/services/app-switcher.service"
    );
    const apps = parseAppsResponse(APPS_FROM_CENTER, "gezyteach");
    expect(apps.map((a) => a.clientId)).toEqual(["gezyteach", "gezycbt"]);
    expect(apps[0]?.current).toBe(true);
    expect(apps[0]?.ssoReady).toBe(true); // 1 -> true
    expect(apps[1]?.current).toBe(false);
    expect(apps[1]?.icon).toBe("📝");
  });

  test("terbungkus {apps:[...]} diterima sama", async () => {
    const { parseAppsResponse } = await import(
      "../src/services/app-switcher.service"
    );
    const apps = parseAppsResponse({ apps: APPS_FROM_CENTER }, "gezyteach");
    expect(apps.map((a) => a.clientId)).toEqual(["gezyteach", "gezycbt"]);
  });

  test("respons aneh -> daftar kosong", async () => {
    const { parseAppsResponse } = await import(
      "../src/services/app-switcher.service"
    );
    expect(parseAppsResponse(null, "gezyteach")).toEqual([]);
    expect(parseAppsResponse({ error: "x" }, "gezyteach")).toEqual([]);
    expect(parseAppsResponse("teks", "gezyteach")).toEqual([]);
  });
});

describe("getAppsForSub (fetch disuntik)", () => {

  function mockFetch(handler: (url: string, init: any) => Response) {
    const calls: { url: string; init: any }[] = [];
    const fetchFn = (async (url: any, init: any) => {
      calls.push({ url: String(url), init });
      return handler(String(url), init);
    }) as typeof fetch;
    return { calls, fetchFn };
  }

  test("token client_credentials directory:read lalu GET apps per sub; cache per pengguna", async () => {
    const savedBase = process.env.GEZYLOGIN_BASE_URL;
    process.env.GEZYLOGIN_BASE_URL = "https://sso.contoh.id";
    process.env.GEZYLOGIN_CLIENT_ID = "gezyteach";
    process.env.GEZYLOGIN_CLIENT_SECRET = "secret-uji";
    const svc = await import("../src/services/app-switcher.service");
    svc.clearAppSwitcherCache();

    const { calls, fetchFn } = mockFetch((url) => {
      if (url.endsWith("/oauth/token")) {
        return Response.json({ access_token: "token-uji", expires_in: 900 });
      }
      return Response.json({ apps: APPS_FROM_CENTER });
    });

    const apps = await svc.getAppsForSub(42, { fetchFn });
    expect(apps?.map((a) => a.clientId)).toEqual(["gezyteach", "gezycbt"]);
    expect(calls.length).toBe(2);
    expect(calls[0]?.url).toBe("https://sso.contoh.id/oauth/token");
    const tokenBody = JSON.parse(calls[0]?.init.body);
    expect(tokenBody.grant_type).toBe("client_credentials");
    expect(tokenBody.scope).toBe("directory:read");
    expect(tokenBody.client_id).toBe("gezyteach");
    expect(tokenBody.client_secret).toBe("secret-uji");
    expect(calls[1]?.url).toBe(
      "https://sso.contoh.id/api/directory/users/42/apps",
    );
    expect(calls[1]?.init.headers.Authorization).toBe("Bearer token-uji");
    // Secret/token tidak ikut di hasil yang dikirim ke browser.
    expect(JSON.stringify(apps)).not.toContain("secret-uji");
    expect(JSON.stringify(apps)).not.toContain("token-uji");

    // Panggilan kedua sub sama: dari cache, tanpa fetch baru.
    const again = await svc.getAppsForSub(42, { fetchFn });
    expect(again?.length).toBe(2);
    expect(calls.length).toBe(2);
    if (savedBase) process.env.GEZYLOGIN_BASE_URL = savedBase;
  });

  test("tanpa sub / tanpa secret -> null (fallback Portal), tanpa fetch", async () => {
    const svc = await import("../src/services/app-switcher.service");
    svc.clearAppSwitcherCache();
    const { calls, fetchFn } = mockFetch(() => Response.json({}));
    expect(await svc.getAppsForSub(null, { fetchFn })).toBeNull();
    expect(await svc.getAppsForSub("", { fetchFn })).toBeNull();

    delete process.env.GEZYLOGIN_CLIENT_SECRET;
    expect(await svc.getAppsForSub(42, { fetchFn })).toBeNull();
    expect(calls.length).toBe(0);
    process.env.GEZYLOGIN_CLIENT_SECRET = "secret-uji";
  });

  test("pusat menolak / jaringan gagal -> null, tidak melempar", async () => {
    const svc = await import("../src/services/app-switcher.service");
    svc.clearAppSwitcherCache();
    const denied = mockFetch(() =>
      Response.json({ error: "invalid_client" }, { status: 401 }),
    );
    expect(await svc.getAppsForSub(7, { fetchFn: denied.fetchFn })).toBeNull();

    svc.clearAppSwitcherCache();
    const down = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    expect(await svc.getAppsForSub(7, { fetchFn: down })).toBeNull();
  });
});

describe("render header + versi", () => {
  test("Layout guru: tombol Aplikasi + Portal fallback + versi footer", async () => {
    const savedBase = process.env.GEZYLOGIN_BASE_URL;
    process.env.GEZYLOGIN_BASE_URL = "https://sso.pakgun.web.id";
    const { Layout } = await import("../src/components/Layout");
    const { APP_VERSION } = await import("../src/version");
    const html = await (
      <Layout
        title="Beranda"
        user={{
          id: 1,
          name: "Guru Uji",
          email: "guru@gezyteach.local",
          nip: null,
          role: "guru",
          directoryUserId: 42,
        }}
      >
        <p>isi</p>
      </Layout>
    ).toString();
    expect(html).toContain('aria-label="Aplikasi"');
    expect(html).toContain("gt-app-switcher-btn");
    expect(html).toContain("https://sso.pakgun.web.id/portal");
    expect(html).toContain(`Versi ${APP_VERSION}`);
    // Muncul di topbar HP dan sidebar desktop.
    expect(html.split('aria-label="Aplikasi"').length - 1).toBe(2);
    // Panel sidebar rata-kiri supaya tidak keluar layar.
    expect(html).toContain("gt-app-switcher-panel-left");
    if (savedBase) process.env.GEZYLOGIN_BASE_URL = savedBase;
  });

  test("StudentLayout: tombol Aplikasi + versi footer", async () => {
    const { StudentLayout } = await import(
      "../src/components/StudentLayout"
    );
    const { APP_VERSION } = await import("../src/version");
    const html = await (
      <StudentLayout
        title="Beranda"
        student={{
          id: 1,
          classId: 1,
          name: "Siswa Uji",
          loginId: "1001",
          directoryStudentId: 99,
        }}
      >
        <p>isi</p>
      </StudentLayout>
    ).toString();
    expect(html).toContain('aria-label="Aplikasi"');
    expect(html).toContain(`Versi ${APP_VERSION}`);
  });

  test("versi package.json sama dengan APP_VERSION", async () => {
    const { APP_VERSION } = await import("../src/version");
    const pkg = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    );
    expect(pkg.version).toBe(APP_VERSION);
    expect(APP_VERSION).toBe("1.3.1");
  });
});

// ---------------------------------------------------------------------------
// Endpoint /api/app-switcher: DB sementara + pusat tiruan
// ---------------------------------------------------------------------------

const tmpDir = mkdtempSync(join(tmpdir(), "gezyteach-appswitcher-test-"));
let appFetch: (req: Request) => Response | Promise<Response>;
let mockServer: ReturnType<typeof Bun.serve>;
let db: any;
let mappedCookie = "";
let localCookie = "";

beforeAll(async () => {
  process.env.DATABASE_URL = join(tmpDir, "test.db");
  process.env.GEZYLOGIN_CLIENT_ID = "gezyteach";
  process.env.GEZYLOGIN_CLIENT_SECRET = "secret-uji";

  mockServer = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/oauth/token" && req.method === "POST") {
        const body: any = await req.json().catch(() => ({}));
        if (
          body.grant_type !== "client_credentials" ||
          body.scope !== "directory:read" ||
          body.client_secret !== "secret-uji"
        ) {
          return Response.json({ error: "invalid_client" }, { status: 401 });
        }
        return Response.json({ access_token: "token-uji", expires_in: 900 });
      }
      if (url.pathname === "/api/directory/users/42/apps") {
        if (req.headers.get("Authorization") !== "Bearer token-uji") {
          return Response.json({ error: "invalid_token" }, { status: 401 });
        }
        return Response.json(APPS_FROM_CENTER); // array langsung
      }
      return new Response("tidak ditemukan", { status: 404 });
    },
  });
  process.env.GEZYLOGIN_BASE_URL = `http://127.0.0.1:${mockServer.port}`;

  const dbMod = await import("../src/db/index");
  db = dbMod.db;
  const { migrate } = await import("drizzle-orm/bun-sqlite/migrator");
  migrate(db, {
    migrationsFolder: new URL("../src/db/migrations", import.meta.url)
      .pathname,
  });

  const { users, sessions } = await import("../src/db/schema");
  const hash = await Bun.password.hash("password-uji-123");
  const inserted = await db
    .insert(users)
    .values([
      {
        name: "Guru Terpetakan",
        email: "terpetakan@gezyteach.local",
        nip: "198501012010011001",
        passwordHash: hash,
        role: "guru",
        directoryUserId: 42,
      },
      {
        name: "Guru Lokal",
        email: "lokal@gezyteach.local",
        passwordHash: hash,
        role: "guru",
        directoryUserId: null,
      },
    ])
    .returning();
  await db.insert(sessions).values([
    {
      id: "sesi-terpetakan",
      userId: inserted[0].id,
      expiresAt: Date.now() + 60_000,
    },
    {
      id: "sesi-lokal",
      userId: inserted[1].id,
      expiresAt: Date.now() + 60_000,
    },
  ]);
  mappedCookie = "gezyteach_session=sesi-terpetakan";
  localCookie = "gezyteach_session=sesi-lokal";

  const svc = await import("../src/services/app-switcher.service");
  svc.clearAppSwitcherCache();

  const appMod = await import("../src/index");
  appFetch = appMod.default.fetch;
});

afterAll(() => {
  mockServer?.stop();
});

describe("GET /api/app-switcher", () => {
  beforeAll(async () => {
    const svc = await import("../src/services/app-switcher.service");
    svc.clearAppSwitcherCache();
  });

  test("guru terpetakan sub: daftar aplikasi, gezyteach current, tanpa secret/token", async () => {
    const res = await appFetch(
      new Request("http://localhost/api/app-switcher", {
        headers: { Cookie: mappedCookie },
      }),
    );
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.fallback).toBe(false);
    expect(body.apps.map((a: any) => a.client_id)).toEqual([
      "gezyteach",
      "gezycbt",
    ]);
    expect(body.apps[0].current).toBe(true);
    expect(body.apps[1].href).toContain("cbt.pakgun.web.id");
    expect(JSON.stringify(body)).not.toContain("secret-uji");
    expect(JSON.stringify(body)).not.toContain("token-uji");
  });

  test("guru lokal tanpa sub: fallback hanya Portal", async () => {
    const res = await appFetch(
      new Request("http://localhost/api/app-switcher", {
        headers: { Cookie: localCookie },
      }),
    );
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.fallback).toBe(true);
    expect(body.apps).toEqual([]);
    expect(body.portal_url).toBe(
      `http://127.0.0.1:${mockServer.port}/portal`,
    );
  });

  test("tanpa sesi: 401", async () => {
    const res = await appFetch(
      new Request("http://localhost/api/app-switcher"),
    );
    expect(res.status).toBe(401);
  });

  test("halaman /app guru memuat tombol Aplikasi di header", async () => {
    const res = await appFetch(
      new Request("http://localhost/app", {
        headers: { Cookie: mappedCookie },
      }),
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('aria-label="Aplikasi"');
    expect(html).toContain("Versi 1.3.1");
    expect(html).not.toContain("secret-uji");
  });
});
