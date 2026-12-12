/**
 * Tes skrip penggabungan siswa ganda (scripts/merge-student-duplicates.ts).
 *
 * DB contoh meniru keadaan live sesudah sync pertama: baris lama
 * nis "NISN/NIS-lokal" + riwayat nilai/absensi, baris baru dari sync
 * nis "NISN" + directory_student_id + kosong. Ditambah kasus tepi:
 * siswa lama tanpa pasangan, baris baru yang ternyata berriwayat
 * (harus dilewati), dan pasangan ambigu (tidak boleh ditebak).
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";

const tmpDir = mkdtempSync(join(tmpdir(), "gezyteach-merge-test-"));
const testDbPath = join(tmpDir, "test.db");
const repoRoot = new URL("..", import.meta.url).pathname;

let db: any;
let merge: typeof import("../scripts/merge-student-duplicates");
let oldAfifaId: number;
let newAfifaId: number;
let totalAwal: number;

beforeAll(async () => {
  const { Database } = await import("bun:sqlite");
  const { drizzle } = await import("drizzle-orm/bun-sqlite");
  const schema = await import("../src/db/schema");
  const sqlite = new Database(testDbPath, { create: true });
  sqlite.exec("PRAGMA journal_mode = WAL;");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  db = drizzle(sqlite, { schema });
  const { migrate } = await import("drizzle-orm/bun-sqlite/migrator");
  migrate(db, {
    migrationsFolder: new URL("../src/db/migrations", import.meta.url).pathname,
  });

  const { users, classes, students, schedules, assessmentPlans, scores, attendance } =
    schema;
  const hash = await Bun.password.hash("password-uji-123");
  const [guru] = await db
    .insert(users)
    .values({ name: "Guru Uji", email: "guru@gezyteach.local", passwordHash: hash, role: "guru" })
    .returning({ id: users.id });
  const [kelas81] = await db
    .insert(classes)
    .values({ name: "Kelas 8.1", code: "8.1", level: "8", academicYear: "2026/2027", directoryClassId: 201 })
    .returning({ id: classes.id });
  const [kelas82] = await db
    .insert(classes)
    .values({ name: "Kelas 8.2", code: "8.2", level: "8", academicYear: "2026/2027", directoryClassId: 202 })
    .returning({ id: classes.id });

  // Pasangan normal seperti live: lama berriwayat, baru kosong.
  const [oldAfifa] = await db
    .insert(students)
    .values({
      classId: kelas81.id,
      nis: "0125774157/10127",
      name: "AFIFA AZRA SALSABILA",
      gender: "P",
      active: true,
      loginId: "10127",
      pinHash: "hash-pin-afifa",
    })
    .returning({ id: students.id });
  oldAfifaId = oldAfifa.id;
  const [newAfifa] = await db
    .insert(students)
    .values({
      classId: kelas81.id,
      nis: "0125774157",
      name: "Afifa Azra Salsabila",
      gender: "P",
      active: true,
      directoryStudentId: 292,
    })
    .returning({ id: students.id });
  newAfifaId = newAfifa.id;

  const [schedule] = await db
    .insert(schedules)
    .values({ userId: guru.id, classId: kelas81.id, subject: "Matematika", dayOfWeek: 1, startTime: "07:00", endTime: "08:00" })
    .returning({ id: schedules.id });
  const [plan] = await db
    .insert(assessmentPlans)
    .values({ classId: kelas81.id, subject: "Matematika", name: "UH 1", weight: 1 })
    .returning({ id: assessmentPlans.id });
  await db.insert(scores).values({ studentId: oldAfifaId, assessmentPlanId: plan.id, value: 90 });
  await db.insert(attendance).values({ studentId: oldAfifaId, scheduleId: schedule.id, date: "2026-12-10", status: "H" });

  // Pasangan nol depan hilang: lama 9 digit, baru 10 digit.
  await db.insert(students).values([
    {
      classId: kelas81.id,
      nis: "137920731",
      name: "Abidzar Lama",
      active: true,
      loginId: "10299",
      pinHash: "hash-pin-abidzar",
    },
    {
      classId: kelas81.id,
      nis: "0137920731",
      name: "ABIDZAR ZAFRAN MAULANA",
      active: true,
      directoryStudentId: 293,
    },
  ]);

  // Siswa lama tanpa pasangan di pusat.
  await db.insert(students).values({
    classId: kelas81.id,
    nis: "0999999999/555",
    name: "Siswa Tanpa Pasangan",
    active: true,
  });

  // Pasangan yang baris barunya ternyata berriwayat -> harus dilewati.
  await db.insert(students).values({
    classId: kelas82.id,
    nis: "0111111111/111",
    name: "Siswa Riwayat Lama",
    active: true,
  });
  const [newBerriwayat] = await db
    .insert(students)
    .values({
      classId: kelas82.id,
      nis: "0111111111",
      name: "Siswa Riwayat Baru",
      active: true,
      directoryStudentId: 300,
    })
    .returning({ id: students.id });
  const [schedule82] = await db
    .insert(schedules)
    .values({ userId: guru.id, classId: kelas82.id, subject: "Matematika", dayOfWeek: 2, startTime: "07:00", endTime: "08:00" })
    .returning({ id: schedules.id });
  await db.insert(attendance).values({
    studentId: newBerriwayat.id,
    scheduleId: schedule82.id,
    date: "2026-12-10",
    status: "H",
  });

  // Ambigu: dua baris lama, satu prefix, kelas sama.
  await db.insert(students).values([
    { classId: kelas82.id, nis: "0222222222/1", name: "Siswa Ambigu Satu", active: true },
    { classId: kelas82.id, nis: "0222222222/2", name: "Siswa Ambigu Dua", active: true },
    {
      classId: kelas82.id,
      nis: "0222222222",
      name: "Siswa Ambigu Pusat",
      active: true,
      directoryStudentId: 301,
    },
  ]);

  totalAwal = (await db.select().from(students)).length;
  merge = await import("../scripts/merge-student-duplicates");
});

describe("penggabungan siswa ganda", () => {
  test("dry-run: laporan benar, tidak menulis apa pun", async () => {
    const { students } = await import("../src/db/schema");
    const report = await merge.mergeStudentDuplicates(db, { apply: false });
    expect(report.totalBefore).toBe(totalAwal);
    expect(report.pairsFound).toBe(3); // Afifa + nol depan + pasangan berriwayat
    expect(report.pairsByRule["garis-miring"]).toBe(2);
    expect(report.pairsByRule["nol-depan"]).toBe(1);
    expect(report.merged).toBe(2); // Afifa + nol depan yang aman digabung
    expect(report.skipped.length).toBe(3); // 1 berriwayat + 2 ambigu
    expect(report.skipped.some((s) => s.reason.includes("riwayat"))).toBe(true);
    expect(report.skipped.filter((s) => s.reason.includes("ambigu")).length).toBe(2);
    expect(report.unpairedOld.length).toBe(1);
    expect(report.unpairedOld[0]?.name).toBe("Siswa Tanpa Pasangan");
    expect(report.totalAfter).toBe(totalAwal - 2);
    // DB tidak berubah.
    expect((await db.select().from(students)).length).toBe(totalAwal);
    const [oldRow] = await db.select().from(students).where(eq(students.id, oldAfifaId));
    expect(oldRow.directoryStudentId).toBeNull();
    expect(oldRow.nis).toBe("0125774157/10127");
  });

  test("CLI dry-run: mencetak laporan tanpa menulis", async () => {
    const proc = Bun.spawnSync(
      ["bun", "run", "scripts/merge-student-duplicates.ts"],
      {
        cwd: repoRoot,
        env: { ...process.env, DATABASE_URL: testDbPath },
      },
    );
    expect(proc.exitCode).toBe(0);
    const out = proc.stdout.toString();
    expect(out).toContain("dry-run");
    expect(out).toContain("Pasangan ditemukan  : 3");
    expect(out).toContain("Siswa Tanpa Pasangan");
    const { students } = await import("../src/db/schema");
    expect((await db.select().from(students)).length).toBe(totalAwal);
  });

  test("apply: identitas pusat pindah ke baris lama, riwayat utuh, baris baru hilang", async () => {
    const { students, scores, attendance } = await import("../src/db/schema");
    const report = await merge.mergeStudentDuplicates(db, { apply: true });
    expect(report.merged).toBe(2);
    expect(report.totalAfter).toBe(totalAwal - 2);

    const [mergedRow] = await db.select().from(students).where(eq(students.id, oldAfifaId));
    expect(mergedRow.directoryStudentId).toBe(292);
    expect(mergedRow.nis).toBe("0125774157");
    expect(mergedRow.name).toBe("Afifa Azra Salsabila"); // pusat menang
    expect(mergedRow.gender).toBe("P");
    // login_id + PIN baris lama tidak disentuh.
    expect(mergedRow.loginId).toBe("10127");
    expect(mergedRow.pinHash).toBe("hash-pin-afifa");
    // Baris baru hilang; tidak ada lagi NIS format lama untuk Afifa.
    expect(
      (await db.select().from(students).where(eq(students.id, newAfifaId))).length,
    ).toBe(0);
    expect(
      (await db.select().from(students).where(eq(students.nis, "0125774157/10127"))).length,
    ).toBe(0);
    // Riwayat tetap menempel di baris lama.
    const nilai = await db.select().from(scores).where(eq(scores.studentId, oldAfifaId));
    expect(nilai.length).toBe(1);
    expect(nilai[0].value).toBe(90);
    const absen = await db
      .select()
      .from(attendance)
      .where(eq(attendance.studentId, oldAfifaId));
    expect(absen.length).toBe(1);
    // Pasangan berriwayat + ambigu + tanpa pasangan tidak berubah.
    expect((await db.select().from(students)).length).toBe(totalAwal - 2);
    // Pasangan nol depan: baris lama kini ber-NIS pusat + terhubung,
    // login/PIN utuh, baris baru hilang.
    const abidzar = await db
      .select()
      .from(students)
      .where(eq(students.nis, "0137920731"));
    expect(abidzar.length).toBe(1);
    expect(abidzar[0].directoryStudentId).toBe(293);
    expect(abidzar[0].loginId).toBe("10299");
    expect(abidzar[0].pinHash).toBe("hash-pin-abidzar");
  });

  test("jalan kedua idempotent: tidak ada lagi yang digabung", async () => {
    const { students } = await import("../src/db/schema");
    const before = (await db.select().from(students)).length;
    const report = await merge.mergeStudentDuplicates(db, { apply: true });
    expect(report.merged).toBe(0);
    expect(report.totalBefore).toBe(before);
    expect(report.totalAfter).toBe(before);
    expect((await db.select().from(students)).length).toBe(before);
  });

  test("CLI --apply: membuat cadangan DB dan mencetak lokasinya", async () => {
    const proc = Bun.spawnSync(
      ["bun", "run", "scripts/merge-student-duplicates.ts", "--apply"],
      {
        cwd: repoRoot,
        env: { ...process.env, DATABASE_URL: testDbPath },
      },
    );
    expect(proc.exitCode).toBe(0);
    const out = proc.stdout.toString();
    expect(out).toContain("Cadangan database dibuat:");
    expect(out).toContain(".bak-merge-");
    const backups = readdirSync(tmpDir).filter((f) => f.includes(".bak-merge-"));
    expect(backups.length).toBeGreaterThan(0);
  });

  test("CLI dengan DB tidak ada: gagal jelas, tidak membuat DB kosong", async () => {
    const missing = join(tmpDir, "tidak-ada.db");
    const proc = Bun.spawnSync(
      ["bun", "run", "scripts/merge-student-duplicates.ts"],
      {
        cwd: repoRoot,
        env: { ...process.env, DATABASE_URL: missing },
      },
    );
    expect(proc.exitCode).not.toBe(0);
    expect(proc.stderr.toString()).toContain("Database tidak ditemukan");
    expect(existsSync(missing)).toBe(false);
  });
});
