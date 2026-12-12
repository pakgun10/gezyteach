/**
 * Penggabungan siswa ganda hasil sync Directory pertama.
 *
 * Latar: NIS siswa lama di Teach berformat "NISN/NIS-lokal"
 * (mis. "0125774157/10127"), sedangkan Directory GezyLogin mengirim
 * NISN saja ("0125774157"). Sebagian siswa lama lain NIS-nya NISN
 * yang nol depannya hilang (mis. "137920731", 9 digit). Sync pertama
 * karena itu tidak mengenali siswa lama dan membuat baris baru untuk
 * siswa yang sama:
 * - baris LAMA: directory_student_id NULL, nis "NISN/NIS-lokal",
 *   memegang riwayat nilai/absensi/catatan anekdot + login_id/PIN.
 * - baris BARU: directory_student_id terisi, nis "NISN", kosong.
 *
 * Skrip ini memasangkan keduanya (kelas sama + nis lama berawalan
 * "<nis baru>/"), memindahkan directory_student_id ke baris lama,
 * menormalkan nis baris lama ke format pusat, menyamakan
 * nama/jenis kelamin/aktif dari baris baru (pusat menang), lalu
 * menghapus baris baru. login_id dan pin_hash baris lama TIDAK
 * disentuh. Baris lama tidak pernah dihapus (riwayatnya berantai
 * ON DELETE CASCADE).
 *
 * Keamanan:
 * - Tanpa argumen: dry-run, hanya laporan, tidak menulis apa pun.
 * - --apply: menulis, setelah membuat salinan cadangan file DB
 *   (<db>.bak-merge-<timestamp>) dan mencetak lokasinya.
 * - Pasangan harus unik; yang ambigu atau tanpa pasangan dilaporkan,
 *   tidak dipaksa.
 * - Baris baru yang ternyata punya riwayat (nilai/absensi/catatan/
 *   sesi) DILEWATI dan dilaporkan, tidak dihapus.
 * - Idempotent: jalan kedua menemukan 0 pasangan.
 *
 * Cara pakai (di VPS Teach, dari folder repo):
 *   bun run scripts/merge-student-duplicates.ts           # dry-run
 *   bun run scripts/merge-student-duplicates.ts --apply   # menulis
 *
 * Path DB sama dengan aplikasi: env DATABASE_URL, default
 * ./data/gezyteach.db.
 */
import { eq } from "drizzle-orm";
import {
  anecdotalRecords,
  anecdotalSemesterSummaries,
  attendance,
  scores,
  studentSessions,
  students,
} from "../src/db/schema";
import type { db as appDb } from "../src/db";

type DbLike = typeof appDb;
type StudentRow = typeof students.$inferSelect;

export type MergeRule = "garis-miring" | "nol-depan" | "persis";

export type MergePair = {
  oldRow: StudentRow;
  newRow: StudentRow;
  centreNis: string;
  rule: MergeRule;
};

export type MergeSkip = {
  oldRow: StudentRow;
  newRow: StudentRow | null;
  reason: string;
};

export type MergeReport = {
  apply: boolean;
  totalBefore: number;
  pairsFound: number;
  pairsByRule: Record<MergeRule, number>;
  merged: number;
  skipped: MergeSkip[];
  unpairedOld: StudentRow[];
  otherOld: StudentRow[];
  totalAfter: number;
};

/** Tabel yang mereferensikan students.id — baris baru harus nol di sini. */
const REFERENCE_TABLES = [
  { label: "nilai (scores)", table: scores },
  { label: "absensi (attendance)", table: attendance },
  { label: "catatan anekdot (anecdotal_records)", table: anecdotalRecords },
  {
    label: "ringkasan anekdot (anecdotal_semester_summaries)",
    table: anecdotalSemesterSummaries,
  },
  { label: "sesi siswa (student_sessions)", table: studentSessions },
] as const;

async function referenceCounts(
  dbx: DbLike,
  studentId: number,
): Promise<{ label: string; count: number }[]> {
  const out: { label: string; count: number }[] = [];
  for (const { label, table } of REFERENCE_TABLES) {
    const rows = await dbx
      .select({ id: table.studentId })
      .from(table)
      .where(eq(table.studentId, studentId));
    if (rows.length > 0) out.push({ label, count: rows.length });
  }
  return out;
}

/**
 * NIS pusat yang mungkin menjadi pasangan baris lama ini, atau null
 * bila format NIS lama tidak dikenali. Dua format lama yang ditemukan
 * di live:
 * - "NISN/NIS-lokal" (mis. "0125774157/10127") -> NISN sebelum "/".
 * - NISN yang nol depannya hilang (mis. "137920731", 9 digit, bekas
 *   tersimpan sebagai angka) -> ditambah nol di depan sampai 10 digit.
 */
function centreNisFor(
  oldRow: StudentRow,
): { centreNis: string; rule: MergeRule } | null {
  const nis = (oldRow.nis ?? "").trim();
  if (!nis) return null;
  if (nis.includes("/")) {
    const prefix = nis.split("/")[0]?.trim() ?? "";
    if (!prefix) return null;
    const centreNis = /^\d+$/.test(prefix) ? prefix.padStart(10, "0") : prefix;
    return { centreNis, rule: "garis-miring" };
  }
  if (/^\d+$/.test(nis)) {
    const centreNis = nis.padStart(10, "0");
    return { centreNis, rule: centreNis === nis ? "persis" : "nol-depan" };
  }
  return null;
}

/**
 * Temukan + (bila apply) gabungkan pasangan siswa ganda.
 * Dry-run (apply=false) tidak menulis apa pun.
 */
export async function mergeStudentDuplicates(
  dbx: DbLike,
  opts: { apply: boolean },
): Promise<MergeReport> {
  const all = await dbx.select().from(students);
  const totalBefore = all.length;

  const oldRows = all.filter((s) => s.directoryStudentId === null);
  const newCandidates = all.filter((s) => s.directoryStudentId !== null);

  const pairs: MergePair[] = [];
  const skipped: MergeSkip[] = [];
  const unpairedOld: StudentRow[] = [];
  const otherOld: StudentRow[] = [];

  // Kelompokkan baris lama per (kelas, NIS pusat) untuk mendeteksi
  // ambigu: dua baris lama yang memetakan ke NIS pusat yang sama di
  // kelas yang sama tidak boleh ditebak mana pasangannya.
  const oldByKey = new Map<string, StudentRow[]>();
  const centreByOldId = new Map<number, { centreNis: string; rule: MergeRule }>();
  for (const oldRow of oldRows) {
    const centre = centreNisFor(oldRow);
    if (!centre) {
      otherOld.push(oldRow);
      continue;
    }
    centreByOldId.set(oldRow.id, centre);
    const key = `${oldRow.classId}:${centre.centreNis}`;
    oldByKey.set(key, [...(oldByKey.get(key) ?? []), oldRow]);
  }

  for (const oldRow of oldRows) {
    const centre = centreByOldId.get(oldRow.id);
    if (!centre) continue;
    const { centreNis, rule } = centre;
    const sameKeyOld = oldByKey.get(`${oldRow.classId}:${centreNis}`) ?? [];
    if (sameKeyOld.length > 1) {
      skipped.push({
        oldRow,
        newRow: null,
        reason:
          `ambigu: ada ${sameKeyOld.length} baris lama di kelas yang sama ` +
          `yang memetakan ke NIS pusat "${centreNis}" (${sameKeyOld.map((r) => r.nis).join(", ")}). ` +
          `Perlu dibersihkan manual.`,
      });
      continue;
    }
    const matches = newCandidates.filter(
      (s) => s.classId === oldRow.classId && s.nis === centreNis,
    );
    if (matches.length === 0) {
      unpairedOld.push(oldRow);
      continue;
    }
    if (matches.length > 1) {
      skipped.push({
        oldRow,
        newRow: null,
        reason:
          `ambigu: ada ${matches.length} baris baru di kelas yang sama dengan NIS "${centreNis}". ` +
          `Perlu dibersihkan manual.`,
      });
      continue;
    }
    pairs.push({ oldRow, newRow: matches[0] as StudentRow, centreNis, rule });
  }

  let merged = 0;
  for (const pair of pairs) {
    const refs = await referenceCounts(dbx, pair.newRow.id);
    if (refs.length > 0) {
      skipped.push({
        oldRow: pair.oldRow,
        newRow: pair.newRow,
        reason:
          `baris baru (id ${pair.newRow.id}) ternyata punya riwayat: ` +
          refs.map((r) => `${r.label} x${r.count}`).join(", ") +
          `. Dilewati supaya riwayat tidak hilang; perlu digabung manual.`,
      });
      continue;
    }
    if (opts.apply) {
      // Satu transaksi per pasangan. Urutan penting: hapus baris baru
      // DULU (membebaskan UNIQUE(class_id, nis) dan
      // UNIQUE(directory_student_id)), baru perbarui baris lama.
      // login_id + pin_hash baris lama tidak disentuh.
      dbx.transaction((tx) => {
        tx.delete(students).where(eq(students.id, pair.newRow.id)).run();
        tx.update(students)
          .set({
            directoryStudentId: pair.newRow.directoryStudentId,
            nis: pair.centreNis,
            name: pair.newRow.name,
            gender: pair.newRow.gender,
            active: pair.newRow.active,
            updatedAt: Date.now(),
          })
          .where(eq(students.id, pair.oldRow.id))
          .run();
      });
    }
    merged += 1;
  }

  const pairsByRule: Record<MergeRule, number> = {
    "garis-miring": 0,
    "nol-depan": 0,
    persis: 0,
  };
  for (const pair of pairs) pairsByRule[pair.rule] += 1;

  return {
    apply: opts.apply,
    totalBefore,
    pairsFound: pairs.length,
    pairsByRule,
    merged,
    skipped,
    unpairedOld,
    otherOld,
    totalAfter: totalBefore - merged,
  };
}

function printReport(report: MergeReport) {
  console.log(
    report.apply
      ? "=== Penggabungan siswa ganda (APPLY — menulis) ==="
      : "=== Penggabungan siswa ganda (dry-run — tidak menulis apa pun) ===",
  );
  console.log(`Total siswa sebelum : ${report.totalBefore}`);
  console.log(
    `Pasangan ditemukan  : ${report.pairsFound} ` +
      `(format NISN/NIS-lokal: ${report.pairsByRule["garis-miring"]}, ` +
      `nol depan hilang: ${report.pairsByRule["nol-depan"]}, ` +
      `NIS persis: ${report.pairsByRule.persis})`,
  );
  console.log(
    `${report.apply ? "Digabung            " : "Akan digabung       "}: ${report.merged}`,
  );
  console.log(`Dilewati            : ${report.skipped.length}`);
  for (const s of report.skipped) {
    console.log(
      `  - ${s.oldRow.name} (NIS lama ${s.oldRow.nis}, kelas id ${s.oldRow.classId}): ${s.reason}`,
    );
  }
  console.log(`Siswa lama tanpa pasangan di pusat: ${report.unpairedOld.length}`);
  for (const s of report.unpairedOld) {
    console.log(`  - ${s.name} (NIS ${s.nis}, kelas id ${s.classId})`);
  }
  if (report.otherOld.length > 0) {
    console.log(
      `Siswa lama format NIS tidak dikenali: ${report.otherOld.length}`,
    );
    for (const s of report.otherOld) {
      console.log(`  - ${s.name} (NIS ${s.nis}, kelas id ${s.classId})`);
    }
  }
  console.log(
    `Total siswa ${report.apply ? "sesudah" : "akan menjadi"}: ${report.totalAfter}`,
  );
  if (!report.apply && report.merged > 0) {
    console.log(
      "\nIni baru simulasi. Untuk benar-benar menggabungkan, jalankan lagi dengan --apply.",
    );
  }
  if (report.pairsFound === 0 && report.skipped.length === 0) {
    console.log("\nTidak ada pasangan ganda — tidak ada yang perlu digabungkan.");
  }
}

async function main() {
  const apply = process.argv.includes("--apply");
  const databaseUrl = process.env.DATABASE_URL ?? "./data/gezyteach.db";

  const { Database } = await import("bun:sqlite");
  const { drizzle } = await import("drizzle-orm/bun-sqlite");
  const schema = await import("../src/db/schema");

  // Jangan pakai { create: false } sendirian: di Bun 1.3.x (VPS) itu
  // menghasilkan flag buka yang tidak valid -> SQLITE_MISUSE
  // ("bad parameter or other API misuse") bahkan untuk SELECT.
  // Cek keberadaan file sendiri, lalu buka seperti aplikasi
  // ({ create: true }); file sudah ada jadi tidak membuat DB kosong.
  if (databaseUrl !== ":memory:") {
    const { existsSync } = await import("node:fs");
    if (!existsSync(databaseUrl)) {
      throw new Error(
        `Database tidak ditemukan di "${databaseUrl}". ` +
          `Jalankan skrip ini dari folder repo GezyTeach, ` +
          `atau periksa DATABASE_URL di .env.`,
      );
    }
  }
  const sqlite = new Database(databaseUrl, { create: true });
  sqlite.exec("PRAGMA foreign_keys = ON;");
  const dbx = drizzle(sqlite, { schema });

  if (apply && databaseUrl !== ":memory:") {
    const stamp = new Date()
      .toISOString()
      .replace(/[-:]/g, "")
      .replace("T", "-")
      .slice(0, 15);
    const backupPath = `${databaseUrl}.bak-merge-${stamp}`;
    // VACUUM INTO membuat salinan konsisten (termasuk isi WAL).
    sqlite.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}';`);
    console.log(`Cadangan database dibuat: ${backupPath}`);
  }

  const report = await mergeStudentDuplicates(dbx, { apply });
  printReport(report);
  sqlite.close();
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(
      `Gagal: ${e instanceof Error ? e.message : "kesalahan tidak dikenal"}`,
    );
    if (e instanceof Error && e.stack) console.error(e.stack);
    process.exit(1);
  });
}
