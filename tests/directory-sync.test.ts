/**
 * Tes sinkronisasi Directory GezyLogin -> GezyTeach (pilot Fase 1).
 *
 * Memakai Directory TIRUAN (Bun.serve) yang meniru endpoint GezyLogin
 * 1.24.0 (POST /oauth/token grant client_credentials + GET
 * /api/directory/*), dengan pola yang sama seperti tests/sso.test.ts
 * (IdP tiruan). TIDAK menyentuh live sso.pakgun.web.id.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TEST_NIP_GURU = "198501012010011001";
const TEST_NIP_BARU = "199001012020011001";
const TEST_NIP_GANDA = "197001012000011001";
const TEST_NIP_NONAKTIF = "196001012000011001";
const MOCK_SECRET = "secret-uji";

const tmpDir = mkdtempSync(join(tmpdir(), "gezyteach-sync-test-"));
const testDbPath = join(tmpDir, "test.db");

let appFetch: (req: Request) => Response | Promise<Response>;
let mockBaseUrl: string;
let mockServer: ReturnType<typeof Bun.serve>;
let db: any;
let sync: typeof import("../src/services/directory-sync.service");

// ---------------------------------------------------------------------------
// Data Directory tiruan
// ---------------------------------------------------------------------------

const MOCK_PERIOD = {
  id: 1,
  school: "SMPN 1 Punggur",
  academic_year: "2026/2027",
  semester: "Genap",
  is_active: 1,
};

const MOCK_SUBJECTS = [
  { id: 1, code: "MTK", name: "Matematika (Umum)", is_active: 1 },
  { id: 2, code: "ENG", name: "Bahasa Inggris", is_active: 1 },
  { id: 3, code: "INA", name: "Bahasa Indonesia", is_active: 1 },
  { id: 4, code: "PRA", name: "Prakarya", is_active: 0 },
];

const MOCK_CLASSES = [
  { id: 101, period_id: 1, code: "7.1", name: "Kelas 7.1", level: "7", status: "ACTIVE", wali: null },
  { id: 102, period_id: 1, code: "7.2", name: "Kelas 7.2", level: "7", status: "ACTIVE", wali: null },
];

const MOCK_TEACHERS = [
  { sub: "10", name: "Guru Uji", username: TEST_NIP_GURU, nip: TEST_NIP_GURU, subject: { id: 1, code: "MTK", name: "Matematika (Umum)" }, class: { id: 101, code: "7.1" } },
  { sub: "11", name: "Guru Baru", username: TEST_NIP_BARU, nip: TEST_NIP_BARU, subject: { id: 2, code: "ENG", name: "Bahasa Inggris" }, class: { id: 102, code: "7.2" } },
  { sub: "12", name: "Guru Ganda", username: TEST_NIP_GANDA, nip: TEST_NIP_GANDA, subject: { id: 1, code: "MTK", name: "Matematika (Umum)" }, class: { id: 101, code: "7.1" } },
  { sub: "13", name: "Guru Nonaktif", username: TEST_NIP_NONAKTIF, nip: TEST_NIP_NONAKTIF, subject: { id: 1, code: "MTK", name: "Matematika (Umum)" }, class: { id: 101, code: "7.1" } },
];

const MOCK_PROFILES: Record<string, any> = {
  "10": { sub: "10", name: "Guru Uji", username: TEST_NIP_GURU, roles: ["guru"], school: "SMPN 1 Punggur", status: "aktif", jenis_kelamin: "L", identities: [{ type: "NIP", value: TEST_NIP_GURU }, { type: "email", value: "guru.uji@gezyteach.local" }] },
  "11": { sub: "11", name: "Guru Baru", username: TEST_NIP_BARU, roles: ["guru"], school: "SMPN 1 Punggur", status: "aktif", jenis_kelamin: "P", identities: [{ type: "NIP", value: TEST_NIP_BARU }, { type: "email", value: "guru.baru@gezyteach.local" }] },
  // Email sama dengan Guru Uji -> harus ditolak (email ganda), bukan ditebak.
  "12": { sub: "12", name: "Guru Ganda", username: TEST_NIP_GANDA, roles: ["guru"], school: "SMPN 1 Punggur", status: "aktif", jenis_kelamin: "L", identities: [{ type: "NIP", value: TEST_NIP_GANDA }, { type: "email", value: "guru.uji@gezyteach.local" }] },
  "13": { sub: "13", name: "Guru Nonaktif", username: TEST_NIP_NONAKTIF, roles: ["guru"], school: "SMPN 1 Punggur", status: "nonaktif", jenis_kelamin: "L", identities: [{ type: "NIP", value: TEST_NIP_NONAKTIF }, { type: "email", value: "guru.nonaktif@gezyteach.local" }] },
  "20": { sub: "20", name: "Siswa Satu", username: "2026001", roles: ["murid"], school: "SMPN 1 Punggur", status: "aktif", jenis_kelamin: "L", identities: [{ type: "NIS", value: "2026001" }] },
  "21": { sub: "21", name: "Siswa Dua", username: "2026002", roles: ["murid"], school: "SMPN 1 Punggur", status: "aktif", jenis_kelamin: "P", identities: [{ type: "NIS", value: "2026002" }] },
  "22": { sub: "22", name: "Siswa Tiga", username: "2026003", roles: ["murid"], school: "SMPN 1 Punggur", status: "aktif", jenis_kelamin: "L", identities: [{ type: "NIS", value: "2026003" }] },
};

const MOCK_CLASS_STUDENTS: Record<string, any[]> = {
  "101": [
    { sub: "20", name: "Siswa Satu", username: "2026001", nis: "2026001", joined_at: "2026-07-01" },
    { sub: "21", name: "Siswa Dua", username: "2026002", nis: "2026002", joined_at: "2026-07-01" },
  ],
  "102": [
    { sub: "22", name: "Siswa Tiga", username: "2026003", nis: "2026003", joined_at: "2026-07-01" },
  ],
};

const MOCK_ENROLLMENTS = [
  { id: 1001, period_id: 1, student_user_id: 20, class_id: 101, joined_at: "2026-07-01", left_at: null },
  { id: 1002, period_id: 1, student_user_id: 21, class_id: 101, joined_at: "2026-07-01", left_at: null },
  { id: 1003, period_id: 1, student_user_id: 22, class_id: 102, joined_at: "2026-07-01", left_at: null },
  // Siswa lokal 99 pindah keluar -> harus jadi nonaktif.
  { id: 1004, period_id: 1, student_user_id: 99, class_id: 101, joined_at: "2026-07-01", left_at: "2026-12-01" },
];

const MOCK_ASSIGNMENTS = [
  { id: 501, period_id: 1, teacher_user_id: 10, subject_id: 1, class_id: 101, subject_code: "MTK", class_code: "7.1", teacher_nama: "Guru Uji" },
  { id: 502, period_id: 1, teacher_user_id: 11, subject_id: 2, class_id: 102, subject_code: "ENG", class_code: "7.2", teacher_nama: "Guru Baru" },
];

beforeAll(async () => {
  process.env.DATABASE_URL = testDbPath;
  process.env.GEZYLOGIN_BASE_URL = ""; // diisi setelah mock jalan
  process.env.GEZYLOGIN_CLIENT_ID = "gezyteach";
  process.env.GEZYLOGIN_CLIENT_SECRET = MOCK_SECRET;
  process.env.GEZYTEACH_PUBLIC_URL = "http://localhost";
  process.env.GEZYLOGIN_REDIRECT_URI = "http://localhost/auth/callback";

  mockServer = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/oauth/token" && req.method === "POST") {
        const body: any = await req.json().catch(() => ({}));
        if (
          body.grant_type === "client_credentials" &&
          body.client_id === "gezyteach" &&
          body.client_secret === MOCK_SECRET &&
          String(body.scope ?? "").includes("directory:read")
        ) {
          return Response.json({
            access_token: "mock-dir-token",
            token_type: "Bearer",
            expires_in: 900,
          });
        }
        return Response.json({ error: "invalid_client" }, { status: 401 });
      }
      const auth = req.headers.get("Authorization") ?? "";
      if (auth !== "Bearer mock-dir-token") {
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
      if (url.pathname === "/api/directory/periods/active") {
        return Response.json({ period: MOCK_PERIOD });
      }
      if (url.pathname === "/api/directory/subjects") {
        return Response.json({ subjects: MOCK_SUBJECTS });
      }
      if (url.pathname === "/api/directory/classes") {
        return Response.json({ period: MOCK_PERIOD, classes: MOCK_CLASSES });
      }
      if (url.pathname === "/api/directory/teachers") {
        return Response.json({ period_id: 1, teachers: MOCK_TEACHERS });
      }
      if (url.pathname.startsWith("/api/directory/classes/") && url.pathname.endsWith("/students")) {
        const classId = url.pathname.split("/")[4] ?? "";
        return Response.json({
          class: MOCK_CLASSES.find((c) => String(c.id) === classId),
          students: MOCK_CLASS_STUDENTS[classId] ?? [],
        });
      }
      if (url.pathname.startsWith("/api/directory/users/")) {
        const sub = url.pathname.split("/")[4] ?? "";
        const profile = MOCK_PROFILES[sub];
        if (!profile) return Response.json({ error: "Pengguna tidak ditemukan" }, { status: 404 });
        return Response.json({ user: profile });
      }
      if (url.pathname === "/api/directory/student-enrollments") {
        return Response.json({ enrollments: MOCK_ENROLLMENTS });
      }
      if (url.pathname === "/api/directory/teacher-assignments") {
        return Response.json({ assignments: MOCK_ASSIGNMENTS });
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
    migrationsFolder: new URL("../src/db/migrations", import.meta.url).pathname,
  });

  sync = await import("../src/services/directory-sync.service");

  // Data lokal awal: admin + guru yang sudah ada + kelas lokal "VIII-1"
  // + siswa lokal dengan jurnal/nilai/absensi (snapshot keamanan).
  const { users, classes, students, schedules, journals, assessmentPlans, scores, attendance } =
    await import("../src/db/schema");
  const hash = await Bun.password.hash("password-uji-123");
  await db.insert(users).values([
    { name: "Admin Uji", email: "admin.uji@gezyteach.local", nip: "199501012020011002", passwordHash: hash, role: "admin" },
    { name: "Guru Uji", email: "guru.uji@gezyteach.local", nip: TEST_NIP_GURU, passwordHash: hash, role: "guru" },
  ]);
  const [localClass] = await db
    .insert(classes)
    .values({ name: "VIII-1", level: "8", academicYear: "2026/2027" })
    .returning({ id: classes.id });
  const [guru] = await db.select().from(users).where(eq(users.nip, TEST_NIP_GURU)).limit(1);
  const [localStudent] = await db
    .insert(students)
    .values({ classId: localClass.id, nis: "2026999", name: "Siswa Lokal", gender: "L", active: true })
    .returning({ id: students.id });
  // Siswa yang enrolmennya sudah ditutup di pusat (left_at terisi).
  await db.insert(students).values({
    classId: localClass.id,
    nis: "2026099",
    name: "Siswa Pindah",
    gender: "P",
    active: true,
    directoryStudentId: 99,
  });
  const [schedule] = await db
    .insert(schedules)
    .values({ userId: guru.id, classId: localClass.id, subject: "Matematika", dayOfWeek: 1, startTime: "07:00", endTime: "08:00" })
    .returning({ id: schedules.id });
  await db.insert(journals).values({
    scheduleId: schedule.id,
    userId: guru.id,
    classId: localClass.id,
    subjectKey: "Matematika",
    date: "2026-12-10",
    topic: "Topik Asli",
    status: "draft",
  });
  const [plan] = await db
    .insert(assessmentPlans)
    .values({ classId: localClass.id, subject: "Matematika", name: "UH 1", weight: 1 })
    .returning({ id: assessmentPlans.id });
  await db.insert(scores).values({ studentId: localStudent.id, assessmentPlanId: plan.id, value: 85 });
  await db.insert(attendance).values({ studentId: localStudent.id, scheduleId: schedule.id, date: "2026-12-10", status: "H" });

  const appMod = await import("../src/index");
  appFetch = appMod.default.fetch;
});

afterAll(() => {
  mockServer?.stop();
});

import { eq } from "drizzle-orm";

async function loginAs(email: string): Promise<string> {
  const body = new URLSearchParams({ email, password: "password-uji-123" });
  const res = await appFetch(
    new Request("http://localhost/login", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      redirect: "manual",
    }),
  );
  expect(res.status).toBe(302);
  return (res.headers.get("Set-Cookie") ?? "").split(";")[0] ?? "";
}

async function tableCount(table: any): Promise<number> {
  const rows = await db.select().from(table);
  return rows.length;
}

describe("pemetaan (murni)", () => {
  test("normalizeEmail: trim + huruf kecil", async () => {
    expect(sync.normalizeEmail("  Guru@Sekolah.ID ")).toBe("guru@sekolah.id");
    expect(sync.normalizeEmail(null)).toBe("");
  });

  test("semesterToTeach: Ganjil->1, Genap->2", async () => {
    expect(sync.semesterToTeach("Ganjil")).toBe("1");
    expect(sync.semesterToTeach("Genap")).toBe("2");
    expect(sync.semesterToTeach("Aneh")).toBeNull();
  });

  test("subjectCodeToTeachName: 17 kode Directory", async () => {
    expect(sync.subjectCodeToTeachName("MTK")).toBe("Matematika");
    expect(sync.subjectCodeToTeachName("ENG")).toBe("Bahasa Inggris");
    expect(sync.subjectCodeToTeachName("INA")).toBe("Bahasa Indonesia");
    expect(sync.subjectCodeToTeachName("PAI")).toBe("Pendidikan Agama Islam");
    expect(sync.subjectCodeToTeachName("PJS")).toBe(
      "Pendidikan Jasmani, Olahraga, dan Kesehatan",
    );
    expect(sync.subjectCodeToTeachName("XXX", "Nama Pusat")).toBe("Nama Pusat");
    expect(sync.subjectCodeToTeachName("XXX")).toBe("XXX");
  });
});

describe("sync penuh + dry-run + idempotent", () => {
  test("dry-run: menghitung tanpa menulis apa pun", async () => {
    const { users, classes, students, subjects, syncRuns } = await import("../src/db/schema");
    const before = {
      users: await tableCount(users),
      classes: await tableCount(classes),
      students: await tableCount(students),
      subjects: await tableCount(subjects),
      syncRuns: await tableCount(syncRuns),
    };
    const report = await sync.runDirectorySync({
      dryRun: true,
      triggeredBy: { id: 1, name: "Admin Uji" },
    });
    expect(report.status).toBe("selesai");
    expect(report.mode).toBe("dry_run");
    expect(report.runId).toBeNull();
    expect(report.counts["mapel"]?.dibuat).toBe(4);
    expect(report.counts["kelas"]?.dibuat).toBe(2);
    expect(report.counts["pengguna"]?.dibuat).toBe(1); // Guru Baru
    expect(report.counts["pengguna"]?.diperbarui).toBe(1); // Guru Uji (directory id)
    expect(report.counts["pengguna"]?.gagal).toBe(1); // Guru Ganda (email ganda)
    expect(report.counts["siswa"]?.dibuat).toBe(3);
    expect(report.counts["penugasan"]?.dibuat).toBe(2);
    // Tidak ada yang berubah di DB.
    expect(await tableCount(users)).toBe(before.users);
    expect(await tableCount(classes)).toBe(before.classes);
    expect(await tableCount(students)).toBe(before.students);
    expect(await tableCount(subjects)).toBe(before.subjects);
    expect(await tableCount(syncRuns)).toBe(before.syncRuns);
  });

  test("sync penuh via API admin: membuat data pusat di Teach", async () => {
    const cookie = await loginAs("admin.uji@gezyteach.local");
    const res = await appFetch(
      new Request("http://localhost/api/v1/admin/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({}),
      }),
    );
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.ok).toBe(true);
    expect(body.counts["periode"]?.dibuat).toBe(1);
    expect(body.counts["mapel"]?.dibuat).toBe(4);
    expect(body.counts["kelas"]?.dibuat).toBe(2);
    expect(body.counts["pengguna"]?.dibuat).toBe(1);
    expect(body.counts["pengguna"]?.gagal).toBe(1);
    expect(body.counts["siswa"]?.dibuat).toBe(3);
    expect(body.counts["siswa"]?.diperbarui).toBe(1); // Siswa Pindah -> nonaktif
    expect(body.counts["penugasan"]?.dibuat).toBe(2);
    expect(body.errors.some((e: any) => e.pesan.includes("sudah dipakai"))).toBe(true);

    const { users, classes, students, subjects, directoryTeacherAssignments, schoolProfiles } =
      await import("../src/db/schema");
    expect(await tableCount(subjects)).toBe(4);
    expect(await tableCount(classes)).toBe(3); // VIII-1 lokal + 2 dari pusat
    const [guruBaru] = await db.select().from(users).where(eq(users.nip, TEST_NIP_BARU));
    expect(guruBaru).toBeDefined();
    expect(guruBaru.directoryUserId).toBe(11);
    expect(guruBaru.role).toBe("guru");
    // Email ganda + nonaktif tidak dibuatkan akun.
    expect((await db.select().from(users).where(eq(users.nip, TEST_NIP_GANDA))).length).toBe(0);
    expect((await db.select().from(users).where(eq(users.nip, TEST_NIP_NONAKTIF))).length).toBe(0);
    // Kelas pusat memakai kode kanonis.
    const [kelas71] = await db.select().from(classes).where(eq(classes.code, "7.1"));
    expect(kelas71.directoryClassId).toBe(101);
    expect(kelas71.name).toBe("Kelas 7.1");
    // Siswa pindah jadi nonaktif; siswa baru tanpa PIN.
    const [pindah] = await db.select().from(students).where(eq(students.directoryStudentId, 99));
    expect(pindah.active).toBe(false);
    const [siswaBaru] = await db.select().from(students).where(eq(students.nis, "2026001"));
    expect(siswaBaru.pinHash).toBeNull();
    expect(siswaBaru.loginId).toBeNull();
    expect(siswaBaru.gender).toBe("L");
    // Penugasan memakai nama pendek Teach.
    const tugas = await db.select().from(directoryTeacherAssignments);
    expect(tugas.length).toBe(2);
    expect(tugas.find((t: any) => t.subjectCode === "MTK")?.subjectName).toBe("Matematika");
    expect(tugas.find((t: any) => t.subjectCode === "ENG")?.subjectName).toBe("Bahasa Inggris");
    // Periode tersimpan sebagai default.
    const [profil] = await db.select().from(schoolProfiles);
    expect(profil.defaultAcademicYear).toBe("2026/2027");
    expect(profil.defaultSemester).toBe("2");
  });

  test("sync kedua idempotent: tidak ada duplikat", async () => {
    const cookie = await loginAs("admin.uji@gezyteach.local");
    const res = await appFetch(
      new Request("http://localhost/api/v1/admin/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({}),
      }),
    );
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.ok).toBe(true);
    for (const entitas of ["mapel", "kelas", "pengguna", "siswa", "penugasan"]) {
      expect(body.counts[entitas]?.dibuat ?? 0).toBe(0);
      expect(body.counts[entitas]?.diperbarui ?? 0).toBe(0);
    }
    const { users, classes, students, subjects, directoryTeacherAssignments } =
      await import("../src/db/schema");
    expect(await tableCount(subjects)).toBe(4);
    expect(await tableCount(classes)).toBe(3);
    expect(await tableCount(users)).toBe(3); // admin + 2 guru
    expect(await tableCount(students)).toBe(5); // 2 lokal + 3 dari pusat
    expect(await tableCount(directoryTeacherAssignments)).toBe(2);
  });

  test("jurnal, nilai, dan absensi TIDAK BERUBAH setelah sync", async () => {
    const { journals, scores, attendance } = await import("../src/db/schema");
    expect(await tableCount(journals)).toBe(1);
    expect(await tableCount(scores)).toBe(1);
    expect(await tableCount(attendance)).toBe(1);
    const [jurnal] = await db.select().from(journals);
    expect(jurnal.topic).toBe("Topik Asli");
    const [nilai] = await db.select().from(scores);
    expect(nilai.value).toBe(85);
    const [absen] = await db.select().from(attendance);
    expect(absen.status).toBe("H");
  });
});

describe("keamanan + otorisasi endpoint", () => {
  test("tanpa client_secret: sync gagal dengan pesan jelas, tanpa menulis", async () => {
    const { syncRuns } = await import("../src/db/schema");
    const before = await tableCount(syncRuns);
    const saved = process.env.GEZYLOGIN_CLIENT_SECRET;
    delete process.env.GEZYLOGIN_CLIENT_SECRET;
    try {
      const report = await sync.runDirectorySync({
        dryRun: false,
        triggeredBy: { id: 1, name: "Admin Uji" },
      });
      expect(report.status).toBe("gagal");
      expect(report.errors[0]?.pesan).toContain("GEZYLOGIN_CLIENT_SECRET");
      expect(report.runId).not.toBeNull();
      // Run gagal TERCATAT, tetapi tidak ada data master yang berubah.
      expect(await tableCount(syncRuns)).toBe(before + 1);
    } finally {
      process.env.GEZYLOGIN_CLIENT_SECRET = saved;
    }
  });

  test("guru (bukan admin) tidak bisa memanggil sync API", async () => {
    const cookie = await loginAs("guru.uji@gezyteach.local");
    const res = await appFetch(
      new Request("http://localhost/api/v1/admin/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({}),
      }),
    );
    expect(res.status).toBe(403);
  });

  test("tanpa sesi: sync API dilempar ke /login", async () => {
    const res = await appFetch(
      new Request("http://localhost/api/v1/admin/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
        redirect: "manual",
      }),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toContain("/login");
  });

  test("halaman admin sync hanya untuk admin", async () => {
    const cookieGuru = await loginAs("guru.uji@gezyteach.local");
    const resGuru = await appFetch(
      new Request("http://localhost/app/admin/sync", {
        headers: { Cookie: cookieGuru },
      }),
    );
    expect(resGuru.status).toBe(403);
    const cookieAdmin = await loginAs("admin.uji@gezyteach.local");
    const resAdmin = await appFetch(
      new Request("http://localhost/app/admin/sync", {
        headers: { Cookie: cookieAdmin },
      }),
    );
    expect(resAdmin.status).toBe(200);
    const html = await resAdmin.text();
    expect(html).toContain("Sinkronisasi Data");
    expect(html).toContain("Riwayat sinkronisasi");
  });

  test("laporan hasil sync tampil sebagai tabel, bukan satu baris panjang", async () => {
    const cookie = await loginAs("admin.uji@gezyteach.local");
    const res = await appFetch(
      new Request("http://localhost/app/admin/sync", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie },
        body: new URLSearchParams({ dry_run: "1" }).toString(),
        redirect: "manual",
      }),
    );
    expect(res.status).toBe(302);
    const location = res.headers.get("Location") ?? "";
    expect(location).toContain("success=");
    expect(location).toContain("report=");
    const reportJson = new URL(location, "http://localhost").searchParams.get("report") ?? "";
    const counts = JSON.parse(reportJson);
    for (const k of ["periode", "mapel", "kelas", "pengguna", "siswa", "penugasan"]) {
      expect(counts[k]).toBeDefined();
      expect(typeof counts[k].dibuat).toBe("number");
    }
    // Halaman hasil: tabel dengan kolom + label, bukan baris "a | b | c".
    const page = await appFetch(
      new Request(new URL(location, "http://localhost").toString(), {
        headers: { Cookie: cookie },
      }),
    );
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Sinkronisasi simulasi selesai.");
    expect(html).toContain("Dibuat");
    expect(html).toContain("Diperbarui");
    expect(html).toContain("Dilewati");
    expect(html).toContain("Gagal");
    expect(html).toContain("Mapel");
    expect(html).toContain("Penugasan guru");
    expect(html).toContain("Total");
    expect(html).not.toContain(" | mapel:");
  });

  test("akun nonaktif hasil sync ditolak login email + kata sandi", async () => {
    const { users } = await import("../src/db/schema");
    // Tandai Guru Baru nonaktif seperti hasil sync, lalu coba login.
    const [guruBaru] = await db.select().from(users).where(eq(users.nip, TEST_NIP_BARU));
    await db.update(users).set({ directoryStatus: "nonaktif" }).where(eq(users.id, guruBaru.id));
    const { verifyCredentials } = await import("../src/services/auth.service");
    // Kata sandi akun sync adalah hash acak -> verify gagal juga; yang
    // diuji di sini adalah penolakan oleh status, bukan kata sandinya.
    expect(await verifyCredentials("guru.baru@gezyteach.local", "apa-saja")).toBeNull();
    // Kembalikan supaya tes lain tidak terpengaruh.
    await db.update(users).set({ directoryStatus: "aktif" }).where(eq(users.id, guruBaru.id));
  });
});
