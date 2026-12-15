/**
 * Tes sinkronisasi OTOMATIS data master GezyLogin -> GezyTeach (1.4.0).
 *
 * Pusat tiruan lewat fetchFn suntikan (token + /version + /sync-status
 * + endpoint Directory minimal untuk jalur terapkan yang ada).
 * TIDAK menyentuh live sso.pakgun.web.id dan penjadwal tidak dimulai
 * (file ini tidak mengimpor src/index.ts).
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpDir = mkdtempSync(join(tmpdir(), "gezyteach-autosync-test-"));
process.env.DATABASE_URL = join(tmpDir, "test.db");
process.env.GEZYLOGIN_BASE_URL = "http://pusat-tiruan.local";
process.env.GEZYLOGIN_CLIENT_ID = "gezyteach";
process.env.GEZYLOGIN_CLIENT_SECRET = "secret-uji";
delete process.env.GEZYLOGIN_AUTO_SYNC;
delete process.env.GEZYLOGIN_WEBHOOK_SECRET;

let auto: typeof import("../src/services/directory-auto-sync.service");
let db: any;

// Keadaan pusat tiruan yang bisa diubah tiap tes.
let centralVersion = 5;
let assignments: any[] = [];
const statusReports: any[] = [];

const MOCK_PERIOD = {
  id: 1,
  school: "SMPN 1 Punggur",
  academic_year: "2026/2027",
  semester: "Genap",
  is_active: 1,
};

function mockFetch(input: any, init?: any): Promise<Response> {
  const url = new URL(String(input));
  const json = (body: any, status = 200) =>
    Promise.resolve(Response.json(body, { status }));
  if (url.pathname === "/oauth/token") {
    return json({ access_token: "mock-dir-token", expires_in: 900 });
  }
  if (url.pathname === "/api/directory/version") {
    return json({ version: centralVersion, changed_at: "2026-12-15T00:00:00Z" });
  }
  if (url.pathname === "/api/directory/sync-status") {
    statusReports.push(JSON.parse(String(init?.body ?? "{}")));
    return json({ ok: true });
  }
  if (url.pathname === "/api/directory/school") {
    return json({ error: "tidak ada" }, 404);
  }
  if (url.pathname === "/api/directory/periods/active") {
    return json({ period: MOCK_PERIOD });
  }
  if (url.pathname === "/api/directory/subjects") return json({ subjects: [] });
  if (url.pathname === "/api/directory/classes") {
    return json({ period: MOCK_PERIOD, classes: [] });
  }
  if (url.pathname === "/api/directory/teachers") {
    return json({ period_id: 1, teachers: [] });
  }
  if (url.pathname === "/api/directory/student-enrollments") {
    return json({ enrollments: [] });
  }
  if (url.pathname === "/api/directory/teacher-assignments") {
    return json({ assignments });
  }
  return json({ error: "tidak ditemukan" }, 404);
}
const fetchFn = mockFetch as typeof fetch;

async function syncRunCount(): Promise<number> {
  const { syncRuns } = await import("../src/db/schema");
  return (await db.select().from(syncRuns)).length;
}

beforeAll(async () => {
  const dbMod = await import("../src/db/index");
  db = dbMod.db;
  const { migrate } = await import("drizzle-orm/bun-sqlite/migrator");
  migrate(db, {
    migrationsFolder: new URL("../src/db/migrations", import.meta.url).pathname,
  });
  auto = await import("../src/services/directory-auto-sync.service");
});

describe("logika murni", () => {
  test("parseCentralVersion: angka, teks angka, dan yang tidak sah", () => {
    expect(auto.parseCentralVersion({ version: 7, changed_at: "x" })).toEqual({
      version: 7,
      changedAt: "x",
    });
    expect(auto.parseCentralVersion({ version: "8" })?.version).toBe(8);
    expect(auto.parseCentralVersion({ version: -1 })).toBeNull();
    expect(auto.parseCentralVersion({ version: 1.5 })).toBeNull();
    expect(auto.parseCentralVersion({})).toBeNull();
    expect(auto.parseCentralVersion(null)).toBeNull();
  });

  test("decideAutoSync: gerbang, mode manual, perbandingan versi, paksa", () => {
    const base = {
      gatePassed: true,
      autoEnabled: true,
      centralVersion: 5,
      lastSyncedVersion: 5,
    };
    expect(auto.decideAutoSync({ ...base, gatePassed: false })).toBe("menunggu");
    expect(auto.decideAutoSync({ ...base, gatePassed: false, force: true })).toBe("menunggu");
    expect(auto.decideAutoSync({ ...base, autoEnabled: false, centralVersion: 9 })).toBe("manual");
    expect(auto.decideAutoSync({ ...base, autoEnabled: false, force: true })).toBe("manual");
    expect(auto.decideAutoSync(base)).toBe("mutakhir");
    expect(auto.decideAutoSync({ ...base, centralVersion: 4 })).toBe("mutakhir");
    expect(auto.decideAutoSync({ ...base, centralVersion: 6 })).toBe("terapkan");
    expect(auto.decideAutoSync({ ...base, lastSyncedVersion: null })).toBe("terapkan");
    expect(auto.decideAutoSync({ ...base, force: true })).toBe("terapkan");
  });

  test("computeFailedRows + statusFromReport: sebagian tidak bersih", () => {
    const bersih: any = {
      mode: "full", status: "selesai", counts: { siswa: { dibuat: 1, diperbarui: 0, dilewati: 2, gagal: 0 } },
      errors: [], lastEventId: 0, runId: 1,
    };
    expect(auto.computeFailedRows(bersih)).toBe(0);
    expect(auto.statusFromReport(bersih)).toBe("berhasil");
    const gagalHitungan: any = {
      ...bersih,
      counts: { pengguna: { dibuat: 0, diperbarui: 0, dilewati: 0, gagal: 1 } },
      errors: [{ entitas: "pengguna", kunci: "x", pesan: "email ganda" }],
    };
    expect(auto.computeFailedRows(gagalHitungan)).toBe(1);
    expect(auto.statusFromReport(gagalHitungan)).toBe("sebagian");
    // Error per baris tanpa hitungan gagal (profil gagal diambil) tetap sebagian.
    const gagalErrorSaja: any = {
      ...bersih,
      errors: [{ entitas: "siswa", kunci: "1", pesan: "profil gagal" }],
    };
    expect(auto.computeFailedRows(gagalErrorSaja)).toBe(1);
    expect(auto.statusFromReport(gagalErrorSaja)).toBe("sebagian");
    expect(auto.statusFromReport({ ...bersih, status: "gagal" })).toBe("gagal");
  });

  test("jeda minimum 30 detik antar sinkronisasi otomatis", () => {
    expect(auto.autoSyncWaitMs(null, 100_000)).toBe(0);
    expect(auto.autoSyncWaitMs(100_000, 110_000)).toBe(20_000);
    expect(auto.autoSyncWaitMs(100_000, 130_000)).toBe(0);
    expect(auto.autoSyncWaitMs(100_000, 200_000)).toBe(0);
  });

  test("slot berkala :07/:22/:37/:52 WIB dan paksa harian 01.00 WIB", () => {
    // 2026-12-15T00:00:00Z = 07.00 WIB -> slot berikutnya 07.07 WIB.
    const pagi = Date.UTC(2026, 11, 15, 0, 0, 0);
    expect(new Date(auto.nextPeriodicCheckAt(pagi)).toISOString()).toBe(
      "2026-12-15T00:07:00.000Z",
    );
    // Tepat di slot -> slot berikutnya (+15 menit).
    expect(
      new Date(auto.nextPeriodicCheckAt(Date.UTC(2026, 11, 15, 0, 7, 0))).toISOString(),
    ).toBe("2026-12-15T00:22:00.000Z");
    // 17.30 UTC = 00.30 WIB besoknya -> paksa harian 01.00 WIB = 18.00 UTC.
    expect(
      new Date(auto.nextDailySyncAt(Date.UTC(2026, 11, 15, 17, 30, 0))).toISOString(),
    ).toBe("2026-12-15T18:00:00.000Z");
    // 18.00 UTC tepat 01.00 WIB -> besoknya.
    expect(
      new Date(auto.nextDailySyncAt(Date.UTC(2026, 11, 15, 18, 0, 0))).toISOString(),
    ).toBe("2026-12-16T18:00:00.000Z");
  });

  test("verifyKnockSignature: HMAC-SHA256 hex body mentah", () => {
    const body = JSON.stringify({ version: 9 });
    const sig = createHmac("sha256", "rahasia-uji").update(body).digest("hex");
    expect(auto.verifyKnockSignature(body, sig, "rahasia-uji")).toBe(true);
    expect(auto.verifyKnockSignature(body, `sha256=${sig}`, "rahasia-uji")).toBe(true);
    expect(auto.verifyKnockSignature(body, sig, "rahasia-lain")).toBe(false);
    expect(auto.verifyKnockSignature(body, null, "rahasia-uji")).toBe(false);
    expect(auto.verifyKnockSignature(body, "bukan-hex", "rahasia-uji")).toBe(false);
    expect(auto.verifyKnockSignature("body-lain", sig, "rahasia-uji")).toBe(false);
  });

  test("coalesce: permintaan saat berjalan digabung jadi satu cek ulang", async () => {
    let runs = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const coalescer = new auto.CheckCoalescer(async () => {
      runs += 1;
      if (runs === 1) await gate;
    });
    expect(coalescer.request("berkala").started).toBe(true);
    expect(coalescer.request("ketukan").coalesced).toBe(true);
    expect(coalescer.request("ketukan").coalesced).toBe(true);
    expect(coalescer.request("harian", true).coalesced).toBe(true);
    release();
    await coalescer.whenIdle();
    expect(runs).toBe(2);
  });
});

describe("gerbang awal + terapkan + sebagian + mode manual", () => {
  test("belum ada manual berhasil: menunggu, tidak menerapkan, lapor sekali per versi", async () => {
    centralVersion = 5;
    const before = await syncRunCount();
    const result = await auto.performAutoSyncCheck("berkala", {
      fetchFn,
      minIntervalMs: 0,
    });
    expect(result.outcome).toBe("menunggu");
    expect(await syncRunCount()).toBe(before);
    const state = await auto.getAutoSyncState();
    expect(state.gatePassed).toBe(false);
    expect(state.lastStatus).toBe("menunggu");
    expect(state.centralVersion).toBe(5);
    expect(state.lastSyncedVersion).toBeNull();
    const menunggu = statusReports.filter((r) => r.status === "menunggu");
    expect(menunggu.length).toBe(1);
    expect(menunggu[0]).toMatchObject({ version: 5, trigger: "berkala", failed_rows: 0 });

    // Cek ulang versi sama: tidak melapor 'menunggu' lagi (anti spam).
    await auto.performAutoSyncCheck("ketukan", { fetchFn, minIntervalMs: 0 });
    expect(statusReports.filter((r) => r.status === "menunggu").length).toBe(1);
    expect(await syncRunCount()).toBe(before);
  });

  test("riwayat manual lama membuka gerbang; versi baru diterapkan + dilaporkan", async () => {
    const { users, syncRuns } = await import("../src/db/schema");
    const [admin] = await db
      .insert(users)
      .values({
        name: "Admin Uji",
        email: "admin@gezyteach.local",
        passwordHash: "hash-uji",
        role: "admin",
      })
      .returning({ id: users.id });
    // Riwayat sinkronisasi manual SEBELUM 1.4.0.
    await db.insert(syncRuns).values({
      triggeredByUserId: admin.id,
      triggeredByName: "Admin Uji",
      mode: "full",
      status: "selesai",
      counts: "{}",
      errors: "[]",
      lastEventId: 0,
      startedAt: Date.now() - 60_000,
      finishedAt: Date.now() - 50_000,
    });

    const result = await auto.performAutoSyncCheck("berkala", {
      fetchFn,
      minIntervalMs: 0,
    });
    expect(result.outcome).toBe("berhasil");
    const state = await auto.getAutoSyncState();
    expect(state.gatePassed).toBe(true);
    expect(state.initialManualSyncAt).not.toBeNull();
    expect(state.lastSyncedVersion).toBe(5);
    expect(state.lastStatus).toBe("berhasil");
    expect(state.failedRows).toBe(0);
    const berhasil = statusReports.filter((r) => r.status === "berhasil");
    expect(berhasil.at(-1)).toMatchObject({
      version: 5,
      trigger: "berkala",
      failed_rows: 0,
    });
    // Run otomatis tercatat berpemicu sistem (bukan pengguna).
    const runs = await db.select().from(syncRuns);
    const autoRun = runs.at(-1);
    expect(autoRun.triggeredByUserId).toBeNull();
    expect(autoRun.triggeredByName).toContain("Otomatis");
  });

  test("versi sama: mutakhir, tidak ada run baru", async () => {
    const before = await syncRunCount();
    const result = await auto.performAutoSyncCheck("ketukan", {
      fetchFn,
      minIntervalMs: 0,
    });
    expect(result.outcome).toBe("mutakhir");
    expect(await syncRunCount()).toBe(before);
  });

  test("Baris Gagal > 0: sebagian, versi TIDAK dimajukan, dilaporkan", async () => {
    centralVersion = 6;
    // Penugasan guru/kelas tak dikenal -> 1 Baris Gagal di jalur terapkan.
    assignments = [
      {
        id: 501,
        period_id: 1,
        teacher_user_id: 999,
        subject_id: 1,
        class_id: 999,
        subject_code: "MTK",
        class_code: "7.1",
      },
    ];
    const result = await auto.performAutoSyncCheck("ketukan", {
      fetchFn,
      minIntervalMs: 0,
    });
    expect(result.outcome).toBe("sebagian");
    const state = await auto.getAutoSyncState();
    expect(state.lastStatus).toBe("sebagian");
    expect(state.failedRows).toBeGreaterThan(0);
    expect(state.lastSyncedVersion).toBe(5); // tidak maju ke 6
    expect(state.centralVersion).toBe(6);
    const sebagian = statusReports.filter((r) => r.status === "sebagian");
    expect(sebagian.at(-1)).toMatchObject({ version: 6, trigger: "ketukan" });
    expect(sebagian.at(-1).failed_rows).toBeGreaterThan(0);
    assignments = [];
  });

  test("mode Manual: versi tersedia dicatat, tidak diterapkan", async () => {
    await auto.setAutoSyncEnabled(false);
    centralVersion = 7;
    const before = await syncRunCount();
    const result = await auto.performAutoSyncCheck("berkala", {
      fetchFn,
      minIntervalMs: 0,
    });
    expect(result.outcome).toBe("manual");
    expect(await syncRunCount()).toBe(before);
    const state = await auto.getAutoSyncState();
    expect(state.autoEnabled).toBe(false);
    expect(state.centralVersion).toBe(7);
    expect(state.lastSyncedVersion).toBe(5);
    expect(state.lastMessage).toContain("Mode Manual");
    await auto.setAutoSyncEnabled(true);
  });

  test("noteManualSyncFinished: sebagian tidak memajukan, bersih memajukan + lapor manual", async () => {
    const sebagianReport: any = {
      mode: "full",
      status: "selesai",
      counts: { siswa: { dibuat: 0, diperbarui: 0, dilewati: 0, gagal: 2 } },
      errors: [
        { entitas: "siswa", kunci: "1", pesan: "gagal satu" },
        { entitas: "siswa", kunci: "2", pesan: "gagal dua" },
      ],
      lastEventId: 0,
      runId: 99,
    };
    const r1 = await auto.noteManualSyncFinished(sebagianReport, {
      versionBefore: 7,
      fetchFn,
    });
    expect(r1.status).toBe("sebagian");
    expect((await auto.getAutoSyncState()).lastSyncedVersion).toBe(5);

    const bersihReport: any = {
      mode: "full",
      status: "selesai",
      counts: {},
      errors: [],
      lastEventId: 0,
      runId: 100,
    };
    const r2 = await auto.noteManualSyncFinished(bersihReport, {
      versionBefore: 7,
      durationMs: 1234,
      fetchFn,
    });
    expect(r2.status).toBe("berhasil");
    const state = await auto.getAutoSyncState();
    expect(state.lastSyncedVersion).toBe(7);
    expect(state.lastTrigger).toBe("manual");
    const manual = statusReports.filter((r) => r.trigger === "manual");
    expect(manual.at(-1)).toMatchObject({
      version: 7,
      status: "berhasil",
      failed_rows: 0,
      duration_ms: 1234,
    });
  });
});

describe("penerima ketukan", () => {
  test("tanpa secret: 202 sinyal saja; dengan secret: salah 401, benar 202", async () => {
    const { directoryKnockRoutes } = await import(
      "../src/routes/directory-auto-sync"
    );
    const knock = (headers: Record<string, string> = {}) =>
      directoryKnockRoutes.request("/api/directory-sync/knock", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ version: centralVersion }),
      });

    // Cek latar belakang sesudah ketukan diarahkan ke port tertutup
    // supaya gagal cepat (bukan menunggu timeout 5 detik ke host
    // tiruan yang tidak ada); yang diuji di sini respons ketukannya.
    process.env.GEZYLOGIN_BASE_URL = "http://127.0.0.1:1";
    delete process.env.GEZYLOGIN_WEBHOOK_SECRET;
    expect((await knock()).status).toBe(202);
    await auto.whenAutoSyncIdle();

    process.env.GEZYLOGIN_WEBHOOK_SECRET = "rahasia-ketukan-uji";
    try {
      expect((await knock()).status).toBe(401);
      expect(
        (await knock({ "X-Gezy-Signature": "0".repeat(64) })).status,
      ).toBe(401);
      const body = JSON.stringify({ version: centralVersion });
      const sig = createHmac("sha256", "rahasia-ketukan-uji")
        .update(body)
        .digest("hex");
      expect((await knock({ "X-Gezy-Signature": sig })).status).toBe(202);
      await auto.whenAutoSyncIdle();
    } finally {
      delete process.env.GEZYLOGIN_WEBHOOK_SECRET;
      process.env.GEZYLOGIN_BASE_URL = "http://pusat-tiruan.local";
    }
  });
});
