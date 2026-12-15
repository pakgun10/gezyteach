/**
 * Tes identitas sekolah pusat GezyLogin di GezyTeach (nama 1.2.0,
 * teks footer 1.3.0).
 *
 * - Ambil GET /api/directory/school -> {name, footer_text} dengan
 *   token client_credentials scope directory:read (pola
 *   sync/pengalih), cache persisten di
 *   school_profiles.central_school_name (migrasi 0012) +
 *   central_footer_text (migrasi 0013); nama tampil di
 *   header/sidebar/footer/login guru+siswa, teks footer jadi baris
 *   pertama semua footer, Versi tetap versi aplikasi.
 * - Fallback per kolom: pusat gagal/kolom kosong -> cache terakhir;
 *   belum pernah berhasil -> bawaan "SMPN 1 Punggur" dan
 *   "© 2026 GezyTech App · Dikembangkan oleh PakGun"; tidak pernah
 *   kosong.
 * - Kop cetak: school_name (Data Sekolah) tidak diubah pusat.
 * - Respons pengalih aplikasi school:{name, footer_text} ikut
 *   memperbarui cache.
 * Fetch disuntik, DB sementara — tidak menyentuh live.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpDir = mkdtempSync(join(tmpdir(), "gezyteach-schoolname-test-"));
process.env.DATABASE_URL = join(tmpDir, "test.db");
process.env.GEZYLOGIN_BASE_URL = "https://sso.contoh.id";
process.env.GEZYLOGIN_CLIENT_ID = "gezyteach";
process.env.GEZYLOGIN_CLIENT_SECRET = "secret-uji";

const CENTRAL_NAME = "SMP Negeri 1 Punggur";
const CENTRAL_FOOTER = "© 2026 SMP Negeri 1 Punggur · GezyTech";
const DEFAULT_FOOTER = "© 2026 GezyTech App · Dikembangkan oleh PakGun";
const KOP_NAME = "SMPN 1 Punggur (kop cetak)";

let svc: typeof import("../src/services/school-name.service");
let db: any;
let schema: typeof import("../src/db/schema");

function mockFetch(handler: (url: string, init: any) => Response) {
  const calls: { url: string; init: any }[] = [];
  const fetchFn = (async (url: any, init: any) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  }) as typeof fetch;
  return { calls, fetchFn };
}

async function renderLayout(): Promise<string> {
  const { Layout } = await import("../src/components/Layout");
  return (
    await (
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
    ).toString()
  );
}

beforeAll(async () => {
  const dbMod = await import("../src/db/index");
  db = dbMod.db;
  const { migrate } = await import("drizzle-orm/bun-sqlite/migrator");
  migrate(db, {
    migrationsFolder: new URL("../src/db/migrations", import.meta.url)
      .pathname,
  });
  schema = await import("../src/db/schema");
  svc = await import("../src/services/school-name.service");
  svc.resetSchoolNameCacheForTests();
});

describe("parseSchoolIdentityResponse", () => {
  test("{name,footer_text} dan {school:{...}} diterima; kosong/aneh -> null per kolom", () => {
    expect(
      svc.parseSchoolIdentityResponse({
        name: " SMPN 1 Punggur ",
        footer_text: ` ${CENTRAL_FOOTER} `,
      }),
    ).toEqual({ name: "SMPN 1 Punggur", footerText: CENTRAL_FOOTER });
    expect(
      svc.parseSchoolIdentityResponse({
        school: { name: CENTRAL_NAME, footer_text: CENTRAL_FOOTER },
      }),
    ).toEqual({ name: CENTRAL_NAME, footerText: CENTRAL_FOOTER });
    // Satu kolom kosong tidak menggugurkan kolom lain.
    expect(
      svc.parseSchoolIdentityResponse({ name: CENTRAL_NAME, footer_text: "  " }),
    ).toEqual({ name: CENTRAL_NAME, footerText: null });
    expect(
      svc.parseSchoolIdentityResponse({ name: "", footer_text: CENTRAL_FOOTER }),
    ).toEqual({ name: null, footerText: CENTRAL_FOOTER });
    expect(svc.parseFooterTextResponse({ footer_text: 42 })).toBeNull();
    expect(svc.parseSchoolIdentityResponse(null)).toEqual({
      name: null,
      footerText: null,
    });
    expect(svc.parseSchoolNameResponse({ name: " SMPN 1 Punggur " })).toBe(
      "SMPN 1 Punggur",
    );
    expect(
      svc.parseSchoolNameResponse({ school: { name: CENTRAL_NAME } }),
    ).toBe(CENTRAL_NAME);
    expect(svc.parseSchoolNameResponse({ name: "  " })).toBeNull();
    expect(svc.parseSchoolNameResponse({ school: {} })).toBeNull();
    expect(svc.parseSchoolNameResponse(null)).toBeNull();
    expect(svc.parseSchoolNameResponse("teks")).toBeNull();
  });
});

describe("fallback sebelum pernah berhasil", () => {
  test("tampil bawaan, pusat gagal tetap bawaan (tidak kosong)", async () => {
    expect(await svc.ensureSchoolNameLoaded()).toBe("SMPN 1 Punggur");
    expect(svc.getDisplaySchoolName()).toBe(svc.DEFAULT_SCHOOL_NAME);
    expect(svc.DEFAULT_FOOTER_TEXT).toBe(DEFAULT_FOOTER);
    expect(svc.getDisplayFooterText()).toBe(DEFAULT_FOOTER);

    const down = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    expect(await svc.refreshSchoolNameFromCenter({ fetchFn: down })).toBe(
      "SMPN 1 Punggur",
    );

    const html = await renderLayout();
    expect(html).toContain("SMPN 1 Punggur");
    // Footer bawaan persis, baris pertama, lalu nama · Versi aplikasi.
    expect(html).toMatch(
      new RegExp(
        `<span class="block">${DEFAULT_FOOTER}</span>\\s*<span class="block">SMPN 1 Punggur · Versi 1\\.4\\.0</span>`,
      ),
    );
    expect(html).not.toContain("GezyTeach Platform by Pak Gun");
    expect(svc.getDisplayFooterText()).toBe(DEFAULT_FOOTER);
  });
});

describe("ambil nama pusat + cache persisten", () => {
  test("token directory:read lalu GET /school; tampil + tersimpan; kop utuh", async () => {
    // Kop cetak diatur admin lebih dulu — tidak boleh ditimpa pusat.
    const { updateSchoolProfile, getSchoolProfile } = await import(
      "../src/services/school.service"
    );
    await updateSchoolProfile({
      schoolName: KOP_NAME,
      defaultSemester: "1",
    });

    const { calls, fetchFn } = mockFetch((url) => {
      if (url.endsWith("/oauth/token")) {
        return Response.json({ access_token: "token-uji" });
      }
      return Response.json({ name: CENTRAL_NAME, footer_text: CENTRAL_FOOTER });
    });

    const name = await svc.refreshSchoolNameFromCenter({ fetchFn });
    expect(name).toBe(CENTRAL_NAME);
    expect(calls.length).toBe(2);
    expect(calls[0]?.url).toBe("https://sso.contoh.id/oauth/token");
    const tokenBody = JSON.parse(calls[0]?.init.body);
    expect(tokenBody.grant_type).toBe("client_credentials");
    expect(tokenBody.scope).toBe("directory:read");
    expect(tokenBody.client_id).toBe("gezyteach");
    expect(calls[1]?.url).toBe(
      "https://sso.contoh.id/api/directory/school",
    );
    expect(calls[1]?.init.headers.Authorization).toBe("Bearer token-uji");

    // Persisten di DB, kop cetak tidak berubah.
    const profile = await getSchoolProfile();
    expect(profile.centralSchoolName).toBe(CENTRAL_NAME);
    expect(profile.centralFooterText).toBe(CENTRAL_FOOTER);
    expect(svc.getDisplayFooterText()).toBe(CENTRAL_FOOTER);
    expect(profile.centralSchoolNameFetchedAt).toBeGreaterThan(0);
    expect(profile.schoolName).toBe(KOP_NAME);

    // Tampil di sidebar + header HP + footer (Layout guru); teks
    // footer pusat di sidebar + footer utama, baris pertama.
    const html = await renderLayout();
    expect(html.split(CENTRAL_NAME).length - 1).toBeGreaterThanOrEqual(3);
    expect(html.split(CENTRAL_FOOTER).length - 1).toBeGreaterThanOrEqual(2);
    expect(html).toMatch(
      new RegExp(
        `<span class="block">${CENTRAL_FOOTER}</span>\\s*<span class="block">${CENTRAL_NAME} · Versi 1\\.4\\.0</span>`,
      ),
    );
    expect(html).not.toContain(DEFAULT_FOOTER);
    expect(html).not.toContain(KOP_NAME);

    // Portal siswa + halaman login ikut menampilkan nama pusat.
    const { StudentLayout } = await import(
      "../src/components/StudentLayout"
    );
    const studentHtml = await (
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
    expect(studentHtml.split(CENTRAL_NAME).length - 1).toBeGreaterThanOrEqual(2);
    expect(studentHtml).toContain(CENTRAL_FOOTER);
    expect(studentHtml).toContain("Versi 1.4.0");

    const { loginPage } = await import("../src/routes/auth");
    const loginHtml = await loginPage({}).toString();
    expect(loginHtml).toContain(CENTRAL_NAME);
    expect(loginHtml).toContain(CENTRAL_FOOTER);
    expect(loginHtml).toContain("Versi 1.4.0");

    // Login siswa juga punya footer bersama yang sama.
    const { studentAuthRoutes } = await import("../src/routes/student-auth");
    const studentLoginHtml = await (
      await studentAuthRoutes.request("/siswa/login")
    ).text();
    expect(studentLoginHtml).toContain(CENTRAL_NAME);
    expect(studentLoginHtml).toContain(CENTRAL_FOOTER);
    expect(studentLoginHtml).toContain("Versi 1.4.0");
  });

  test("pusat gagal sesudah berhasil -> cache terakhir tetap tampil", async () => {
    const denied = mockFetch(() =>
      Response.json({ error: "invalid_client" }, { status: 401 }),
    );
    expect(
      await svc.refreshSchoolNameFromCenter({ fetchFn: denied.fetchFn }),
    ).toBe(CENTRAL_NAME);
    expect(svc.getDisplaySchoolName()).toBe(CENTRAL_NAME);
    expect(svc.getDisplayFooterText()).toBe(CENTRAL_FOOTER);
  });

  test("kolom kosong tidak menimpa cache; kolom lain tetap diperbarui", async () => {
    const emptyFooter = mockFetch((url) =>
      url.endsWith("/oauth/token")
        ? Response.json({ access_token: "token-uji" })
        : Response.json({ name: CENTRAL_NAME, footer_text: "   " }),
    );
    await svc.refreshSchoolNameFromCenter({ fetchFn: emptyFooter.fetchFn });
    expect(svc.getDisplayFooterText()).toBe(CENTRAL_FOOTER);

    const footerOnly = mockFetch((url) =>
      url.endsWith("/oauth/token")
        ? Response.json({ access_token: "token-uji" })
        : Response.json({ name: "", footer_text: "Footer Baru Pusat" }),
    );
    expect(
      await svc.refreshSchoolNameFromCenter({ fetchFn: footerOnly.fetchFn }),
    ).toBe(CENTRAL_NAME);
    expect(svc.getDisplayFooterText()).toBe("Footer Baru Pusat");
    const [row] = await db.select().from(schema.schoolProfiles).limit(1);
    expect(row.centralSchoolName).toBe(CENTRAL_NAME);
    expect(row.centralFooterText).toBe("Footer Baru Pusat");
  });

  test("restart: cache dimuat lagi dari DB", async () => {
    svc.resetSchoolNameCacheForTests();
    expect(svc.getDisplaySchoolName()).toBe("SMPN 1 Punggur");
    expect(svc.getDisplayFooterText()).toBe(DEFAULT_FOOTER);
    expect(await svc.ensureSchoolNameLoaded()).toBe(CENTRAL_NAME);
    expect(svc.getDisplayFooterText()).toBe("Footer Baru Pusat");
    const html = await renderLayout();
    expect(html).toContain(CENTRAL_NAME);
    expect(html).toContain("Footer Baru Pusat");
  });

  test("respons apps school:{name, footer_text} memperbarui cache", async () => {
    const appSvc = await import("../src/services/app-switcher.service");
    appSvc.clearAppSwitcherCache();
    const { fetchFn } = mockFetch((url) => {
      if (url.endsWith("/oauth/token")) {
        return Response.json({ access_token: "token-uji" });
      }
      return Response.json({
        apps: [
          {
            client_id: "gezyteach",
            name: "GezyTeach",
            icon: null,
            sort_order: 1,
            href: "https://teach.contoh.id/",
            sso_ready: true,
          },
        ],
        school: { name: "Sekolah Dari Apps", footer_text: "Footer Dari Apps" },
      });
    });
    const apps = await appSvc.getAppsForSub(42, { fetchFn });
    expect(apps?.length).toBe(1);
    expect(svc.getDisplaySchoolName()).toBe("Sekolah Dari Apps");
    expect(svc.getDisplayFooterText()).toBe("Footer Dari Apps");
    const [row] = await db.select().from(schema.schoolProfiles).limit(1);
    expect(row.centralSchoolName).toBe("Sekolah Dari Apps");
    expect(row.centralFooterText).toBe("Footer Dari Apps");
    expect(row.schoolName).toBe(KOP_NAME);
  });
});
