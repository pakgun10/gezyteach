import { and, desc, eq, like } from "drizzle-orm";
import { db } from "../db";
import {
  classes,
  directoryTeacherAssignments,
  schoolProfiles,
  students,
  subjects,
  syncRuns,
  users,
} from "../db/schema";
import { mapGezyLoginRoles } from "./sso.service";

/**
 * Sinkronisasi data master GezyLogin Directory -> GezyTeach (pilot Fase 1).
 *
 * Arsitektur (audit sinkronisasi §6, model tarik/pull):
 *   Teach meminta token client_credentials ke GezyLogin
 *   (scope directory:read, 15 menit), lalu menarik data master lewat
 *   Directory API dan melakukan upsert lokal. Satu arah, pusat menang
 *   hanya untuk data master.
 *
 * KEAMANAN — yang TIDAK PERNAH ditulis sync (hanya dibaca/dilewati):
 * journals, assessment_plans, scores, attendance, anecdotal_*,
 * resources, students.pin_hash/login_id, users.password_hash,
 * sessions, sso_states, activity_logs (hanya ditambah baris log sync
 * lewat logActivity di route, bukan di service ini). Sync hanya menulis:
 * users (nama/email/nip/peran/status direktori), classes, students
 * (nama/jenis kelamin/kelas/aktif), subjects,
 * directory_teacher_assignments, school_profiles (default periode),
 * sync_runs (catatan jalannya sync).
 *
 * Aturan pencocokan (audit §4–§5):
 * - Kunci stabil utama adalah id Directory (directory_*_id), lalu
 *   kunci alami (NIP/NIS/kode) sebagai cadangan.
 * - Email dinormalisasi (trim + huruf kecil) saat mencocokkan; email
 *   ganda (dua pengguna berbeda memakai satu email) DITOLAK dan
 *   dilaporkan, bukan ditebak.
 * - Email berubah di pusat -> perbarui baris yang NIP-nya cocok,
 *   jangan buat akun baru.
 * - Pengguna nonaktif di pusat: tidak dibuat; bila sudah ada di Teach,
 *   directory_status-nya diubah jadi 'nonaktif' (login lalu ditolak —
 *   lihat auth.service.ts + routes/sso.tsx).
 * - Wali/mentor DILEWATI pada pilot ini (live mentor_assignments = 0
 *   dan Teach tidak punya kolom wali) dan dicatat sebagai batasan.
 * - NIS siswa lama berformat "NISN/NIS-lokal" dikenali lewat awalan
 *   "<nis-pusat>/" (lihat upsertStudent); siswa ganda yang sudah
 *   terlanjur terbentuk digabung scripts/merge-student-duplicates.ts.
 * - Sync penuh berjalan di latar belakang (startDirectorySync);
 *   dry-run sinkron (runDirectorySync). Tiap panggilan Directory
 *   berbatas waktu (default 15 detik) supaya satu profil yang
 *   menggantung tidak menyandera seluruh sync.
 * - Kelas lokal yang tidak ada di pusat TIDAK dihapus — menghapus kelas
 *   akan menghapus berantai siswa/jadwal/jurnal/nilai/absensi. Kelas
 *   seperti itu dilaporkan sebagai "dilewati".
 */

// ---------------------------------------------------------------------------
// Konfigurasi + token
// ---------------------------------------------------------------------------

export function directoryConfig() {
  const baseUrl = (
    process.env.GEZYLOGIN_BASE_URL ?? "https://sso.pakgun.web.id"
  ).replace(/\/$/, "");
  const clientId = process.env.GEZYLOGIN_CLIENT_ID ?? "gezyteach";
  // Secret TIDAK PERNAH punya nilai default dan tidak pernah dicatat di
  // log. Bila tidak terisi, sync menolak dengan pesan jelas (bukan 401
  // misterius dari GezyLogin). Cara mendapatkannya: Panel Admin
  // GezyLogin -> Klien Aplikasi -> GezyTeach -> rotasi client_secret,
  // lalu simpan di env VPS Teach sebagai GEZYLOGIN_CLIENT_SECRET.
  const clientSecret = process.env.GEZYLOGIN_CLIENT_SECRET ?? "";
  // Batas waktu per panggilan ke GezyLogin. Tanpa ini, satu panggilan
  // yang menggantung (koneksi terbuka tapi tidak pernah menjawab) bisa
  // menyandera seluruh sync selamanya. Bisa diatur lewat env; tes
  // memakai nilai pendek lewat opts.fetchTimeoutMs.
  const fetchTimeoutMs =
    Number(process.env.GEZYLOGIN_FETCH_TIMEOUT_MS) > 0
      ? Number(process.env.GEZYLOGIN_FETCH_TIMEOUT_MS)
      : 15_000;
  return { baseUrl, clientId, clientSecret, fetchTimeoutMs };
}

export class DirectorySyncError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DirectorySyncError";
  }
}

type FetchFn = typeof fetch;

/**
 * Token client_credentials Directory (scope directory:read).
 * Diekspor supaya pengalih aplikasi (app-switcher.service) memakai
 * pola token yang sama persis dengan sync — satu cara meminta token,
 * secret tetap hanya di server.
 */
export async function requestDirectoryToken(
  cfg: ReturnType<typeof directoryConfig>,
  fetchFn: FetchFn,
): Promise<string> {
  if (!cfg.clientSecret) {
    throw new DirectorySyncError(
      "Kredensial Directory belum dikonfigurasi: isi GEZYLOGIN_CLIENT_SECRET di env Teach " +
        "(secret dibuat di Panel Admin GezyLogin -> Klien Aplikasi -> GezyTeach). " +
        "Teach harus menjadi klien confidential untuk memakai Directory API.",
    );
  }
  let res: Response;
  try {
    res = await fetchFn(`${cfg.baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "client_credentials",
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        scope: "directory:read",
      }),
      signal: AbortSignal.timeout(cfg.fetchTimeoutMs),
    });
  } catch (e) {
    throw new DirectorySyncError(
      isTimeoutError(e)
        ? `GezyLogin tidak menjawab dalam ${Math.round(cfg.fetchTimeoutMs / 1000)} detik saat meminta token Directory. Coba lagi sebentar lagi.`
        : "GezyLogin tidak bisa dihubungi. Periksa koneksi dan GEZYLOGIN_BASE_URL, lalu coba lagi.",
    );
  }
  const body: any = await res.json().catch(() => null);
  if (!res.ok || !body?.access_token) {
    throw new DirectorySyncError(
      "GezyLogin menolak kredensial Directory (client_id/secret tidak cocok atau klien bukan confidential). " +
        "Periksa GEZYLOGIN_CLIENT_SECRET dan jenis klien di Panel Admin GezyLogin.",
    );
  }
  return String(body.access_token);
}

/** True bila error berasal dari AbortSignal.timeout (batas waktu habis). */
function isTimeoutError(e: unknown): boolean {
  return (
    e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")
  );
}

/** GET Directory API dengan token Directory. Diekspor untuk app-switcher. */
export async function directoryGet(
  cfg: ReturnType<typeof directoryConfig>,
  token: string,
  path: string,
  fetchFn: FetchFn,
): Promise<any> {
  let res: Response;
  try {
    res = await fetchFn(`${cfg.baseUrl}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(cfg.fetchTimeoutMs),
    });
  } catch (e) {
    throw new DirectorySyncError(
      isTimeoutError(e)
        ? `Directory API tidak menjawab dalam ${Math.round(cfg.fetchTimeoutMs / 1000)} detik untuk ${path}.`
        : `Directory API tidak bisa dihubungi untuk ${path}.`,
    );
  }
  const body: any = await res.json().catch(() => null);
  if (!res.ok) {
    throw new DirectorySyncError(
      `Directory API menolak ${path}: ${res.status} ${body?.error ?? ""}`.trim(),
    );
  }
  return body;
}

/**
 * Jalankan `fn` untuk tiap item dengan batas konkurensi — dipakai agar
 * ratusan panggilan Directory API (satu per guru/siswa) tidak berjalan
 * berurutan. Berurutan, 786 siswa saja sudah melewati batas waktu
 * Cloudflare (~100 detik) dan berakhir 504; paralel (batas 10) sync
 * penuh selesai dalam hitungan belasan detik. Urutan hasil dipertahankan
 * seperti urutan item; penulisan ke DB tetap berurutan di pemanggil.
 */
async function mapPool<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.max(1, Math.min(concurrency, items.length)) },
    async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i] as T);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

// ---------------------------------------------------------------------------
// Pemetaan (murni, mudah diuji)
// ---------------------------------------------------------------------------

/** Normalisasi email untuk pencocokan: buang spasi, huruf kecil semua. */
export function normalizeEmail(email: string | null | undefined): string {
  return (email ?? "").trim().toLowerCase();
}

/** Semester pusat -> semester Teach: Ganjil -> "1", Genap -> "2". */
export function semesterToTeach(semester: string | null | undefined): string | null {
  if (semester === "Ganjil") return "1";
  if (semester === "Genap") return "2";
  return null;
}

/**
 * Kode mapel Directory -> nama mapel yang dipakai di Teach (nama pendek,
 * sama dengan yang selama ini diketik guru di jadwal, mis. "Matematika"
 * bukan "Matematika (Umum)"). Kode yang tidak dikenal: kembalikan nama
 * dari Directory apa adanya (pemanggil yang menyediakannya).
 */
export const SUBJECT_CODE_TO_TEACH_NAME: Record<string, string> = {
  PAI: "Pendidikan Agama Islam",
  KAT: "Pendidikan Agama Katolik",
  KRT: "Pendidikan Agama Kristen",
  HIN: "Pendidikan Agama Hindu",
  BUD: "Pendidikan Agama Buddha",
  KON: "Pendidikan Agama Konghucu",
  PPS: "Pendidikan Pancasila",
  INA: "Bahasa Indonesia",
  ENG: "Bahasa Inggris",
  MTK: "Matematika",
  IPA: "Ilmu Pengetahuan Alam",
  IPS: "Ilmu Pengetahuan Sosial",
  PJS: "Pendidikan Jasmani, Olahraga, dan Kesehatan",
  PRA: "Prakarya",
  INF: "Informatika",
  LPG: "Bahasa Lampung",
  PAK: "Pendidikan Anti Korupsi",
};

export function subjectCodeToTeachName(
  code: string,
  fallbackName?: string | null,
): string {
  return SUBJECT_CODE_TO_TEACH_NAME[code] ?? fallbackName ?? code;
}

// ---------------------------------------------------------------------------
// Bentuk data Directory (yang dipakai sync)
// ---------------------------------------------------------------------------

export type DirectoryPeriod = {
  id: number;
  school?: string;
  academic_year: string;
  semester: string;
  is_active?: number;
};

export type DirectorySubject = {
  id: number;
  code: string;
  name: string;
  is_active?: number | boolean;
};

export type DirectoryClass = {
  id: number;
  period_id: number;
  code: string;
  name: string;
  level?: string | null;
  status?: string;
  wali?: { sub: string; name: string; username: string } | null;
};

export type DirectoryTeacherRow = {
  sub: string;
  name: string;
  username: string;
  nip: string | null;
  subject: { id: number; code: string; name: string };
  class: { id: number; code: string };
};

export type DirectoryStudentRow = {
  sub: string;
  name: string;
  username: string;
  nis: string | null;
  joined_at?: string | null;
};

export type DirectoryUserProfile = {
  sub: string;
  name: string;
  username: string;
  roles: string[];
  school?: string;
  status?: string;
  jenis_kelamin?: string | null;
  identities?: { type: string; value: string }[];
};

export type DirectoryEnrollmentRow = {
  id: number;
  period_id: number;
  student_user_id: number;
  class_id: number;
  joined_at?: string | null;
  left_at?: string | null;
};

export type DirectoryAssignmentRow = {
  id: number;
  period_id: number;
  teacher_user_id: number;
  subject_id: number;
  class_id: number;
  subject_code: string;
  class_code: string;
  teacher_nama?: string;
};

// ---------------------------------------------------------------------------
// Hasil sync
// ---------------------------------------------------------------------------

export type EntityCounts = {
  dibuat: number;
  diperbarui: number;
  dilewati: number;
  gagal: number;
};

export type SyncErrorEntry = {
  entitas: string;
  kunci: string;
  pesan: string;
};

export type SyncCounts = Record<string, EntityCounts>;

export type SyncReport = {
  mode: "full" | "dry_run";
  status: "selesai" | "gagal";
  counts: SyncCounts;
  errors: SyncErrorEntry[];
  /** Kursor inkremental (pilot: selalu 0 — sync penuh, /changes menyusul). */
  lastEventId: number;
  runId: number | null;
};

function emptyCounts(): EntityCounts {
  return { dibuat: 0, diperbarui: 0, dilewati: 0, gagal: 0 };
}

function bump(counts: SyncCounts, entitas: string, field: keyof EntityCounts) {
  counts[entitas] ??= emptyCounts();
  counts[entitas][field] += 1;
}

type DbLike = typeof db;

// ---------------------------------------------------------------------------
// Upsert per entitas (write=false = dry-run: hitung saja, jangan tulis)
// ---------------------------------------------------------------------------

async function upsertPeriod(
  dbx: DbLike,
  period: DirectoryPeriod,
  write: boolean,
  counts: SyncCounts,
) {
  const semester = semesterToTeach(period.semester) as "1" | "2" | null;
  const [existing] = await dbx
    .select()
    .from(schoolProfiles)
    .limit(1);
  if (
    existing?.defaultAcademicYear === period.academic_year &&
    existing?.defaultSemester === semester
  ) {
    bump(counts, "periode", "dilewati");
    return;
  }
  if (!write) {
    bump(counts, "periode", existing ? "diperbarui" : "dibuat");
    return;
  }
  if (existing) {
    await dbx
      .update(schoolProfiles)
      .set({
        defaultAcademicYear: period.academic_year,
        defaultSemester: semester ?? "1",
        updatedAt: Date.now(),
      })
      .where(eq(schoolProfiles.id, existing.id));
    bump(counts, "periode", "diperbarui");
  } else {
    await dbx.insert(schoolProfiles).values({
      id: 1,
      defaultAcademicYear: period.academic_year,
      defaultSemester: semester ?? "1",
    });
    bump(counts, "periode", "dibuat");
  }
}

async function upsertSubject(
  dbx: DbLike,
  s: DirectorySubject,
  write: boolean,
  counts: SyncCounts,
) {
  const [existing] = await dbx
    .select()
    .from(subjects)
    .where(eq(subjects.directorySubjectId, s.id))
    .limit(1);
  const byCode =
    existing ??
    (await dbx
      .select()
      .from(subjects)
      .where(eq(subjects.code, s.code))
      .limit(1))[0];
  const row = existing ?? byCode;
  const isActive = s.is_active === 0 || s.is_active === false ? false : true;
  if (row) {
    if (
      row.name === s.name &&
      row.isActive === isActive &&
      row.directorySubjectId === s.id
    ) {
      bump(counts, "mapel", "dilewati");
      return;
    }
    if (write) {
      await dbx
        .update(subjects)
        .set({
          name: s.name,
          isActive,
          directorySubjectId: s.id,
          updatedAt: Date.now(),
        })
        .where(eq(subjects.id, row.id));
    }
    bump(counts, "mapel", "diperbarui");
    return;
  }
  if (write) {
    await dbx.insert(subjects).values({
      directorySubjectId: s.id,
      code: s.code,
      name: s.name,
      isActive,
    });
  }
  bump(counts, "mapel", "dibuat");
}

async function upsertClass(
  dbx: DbLike,
  c: DirectoryClass,
  academicYear: string,
  write: boolean,
  counts: SyncCounts,
): Promise<number | null> {
  const [byDirId] = await dbx
    .select()
    .from(classes)
    .where(eq(classes.directoryClassId, c.id))
    .limit(1);
  const byCode =
    byDirId ??
    (await dbx
      .select()
      .from(classes)
      .where(eq(classes.code, c.code))
      .limit(1))[0];
  const row = byDirId ?? byCode;
  const status = c.status ?? "ACTIVE";
  if (row) {
    if (
      row.name === c.name &&
      row.level === (c.level ?? null) &&
      row.academicYear === academicYear &&
      row.status === status &&
      row.directoryClassId === c.id
    ) {
      bump(counts, "kelas", "dilewati");
      return row.id;
    }
    if (write) {
      await dbx
        .update(classes)
        .set({
          name: c.name,
          level: c.level ?? null,
          academicYear,
          code: c.code,
          status,
          directoryClassId: c.id,
          updatedAt: Date.now(),
        })
        .where(eq(classes.id, row.id));
    }
    bump(counts, "kelas", "diperbarui");
    return row.id;
  }
  if (write) {
    const [created] = await dbx
      .insert(classes)
      .values({
        name: c.name,
        level: c.level ?? null,
        academicYear,
        code: c.code,
        status,
        directoryClassId: c.id,
      })
      .returning({ id: classes.id });
    if (!created) throw new Error(`Gagal membuat kelas ${c.name} di Teach`);
    bump(counts, "kelas", "dibuat");
    return created.id;
  }
  bump(counts, "kelas", "dibuat");
  // Dry-run: belum ada id lokal — pakai id virtual negatif supaya
  // langkah siswa/penugasan di bawah tetap bisa menghitung (tidak ada
  // tulis ke DB, id ini hanya hidup selama proses sync berjalan).
  return -c.id;
}

function emailFromProfile(profile: DirectoryUserProfile): string | null {
  const fromIdentities = profile.identities?.find(
    (i) => i.type === "email",
  )?.value;
  return normalizeEmail(fromIdentities ?? null) || null;
}

function nipFromProfile(profile: DirectoryUserProfile): string | null {
  const fromIdentities = profile.identities?.find(
    (i) => i.type === "NIP",
  )?.value;
  return (fromIdentities ?? profile.username ?? "").trim() || null;
}

async function upsertTeacher(
  dbx: DbLike,
  profile: DirectoryUserProfile,
  write: boolean,
  counts: SyncCounts,
  errors: SyncErrorEntry[],
): Promise<number | null> {
  const role = mapGezyLoginRoles(profile.roles ?? []);
  if (!role) {
    bump(counts, "pengguna", "dilewati");
    return null;
  }
  const nip = nipFromProfile(profile);
  const dirId = Number(profile.sub);
  const email =
    emailFromProfile(profile) ||
    (nip ? `${nip}@sso.gezyteach.invalid` : null);
  if (!email) {
    errors.push({
      entitas: "pengguna",
      kunci: profile.username,
      pesan: "Tidak ada NIP maupun email — tidak bisa dibuatkan akun Teach.",
    });
    bump(counts, "pengguna", "gagal");
    return null;
  }

  const [byDirId] = Number.isInteger(dirId)
    ? await dbx
        .select()
        .from(users)
        .where(eq(users.directoryUserId, dirId))
        .limit(1)
    : [];
  const byNip =
    byDirId ??
    (nip
      ? (await dbx.select().from(users).where(eq(users.nip, nip)).limit(1))[0]
      : undefined);
  const existing = byDirId ?? byNip;

  if (profile.status === "nonaktif") {
    // Akun nonaktif di pusat: jangan dibuat; bila sudah ada, tandai
    // directory_status-nya supaya login ditolak (lihat auth.service).
    if (existing && existing.directoryStatus !== "nonaktif") {
      if (write) {
        await dbx
          .update(users)
          .set({ directoryStatus: "nonaktif", updatedAt: Date.now() })
          .where(eq(users.id, existing.id));
      }
      bump(counts, "pengguna", "diperbarui");
      return existing.id;
    }
    bump(counts, "pengguna", "dilewati");
    return existing?.id ?? null;
  }

  // Email ganda: pengguna lain sudah memakai email ini -> tolak, laporkan.
  const [emailOwner] = await dbx
    .select()
    .from(users)
    .where(eq(users.email, email))
    .limit(1);
  if (emailOwner && emailOwner.id !== existing?.id) {
    errors.push({
      entitas: "pengguna",
      kunci: profile.username,
      pesan: `Email ${email} sudah dipakai oleh pengguna lain di Teach (NIP ${emailOwner.nip ?? "-"}). Akun tidak dibuat/diubah — bersihkan dulu data gandanya.`,
    });
    bump(counts, "pengguna", "gagal");
    return null;
  }

  if (existing) {
    const needsUpdate =
      existing.name !== profile.name ||
      existing.email !== email ||
      existing.role !== role ||
      existing.directoryStatus !== "aktif" ||
      existing.directoryUserId !== dirId ||
      (nip !== null && existing.nip !== nip);
    if (!needsUpdate) {
      bump(counts, "pengguna", "dilewati");
      return existing.id;
    }
    if (write) {
      await dbx
        .update(users)
        .set({
          name: profile.name,
          email,
          nip: nip ?? existing.nip,
          role,
          directoryStatus: "aktif",
          directoryUserId: Number.isInteger(dirId) ? dirId : existing.directoryUserId,
          updatedAt: Date.now(),
        })
        .where(eq(users.id, existing.id));
    }
    bump(counts, "pengguna", "diperbarui");
    return existing.id;
  }

  if (write) {
    // Akun baru dari sync memakai hash kata sandi acak (seperti JIT):
    // tidak bisa login pakai email + kata sandi sampai admin menetapkan
    // kata sandi. Login hanya lewat SSO.
    const passwordHash = await Bun.password.hash(
      `sso-sync-tidak-ada-sandi:${crypto.randomUUID()}`,
    );
    const [created] = await dbx
      .insert(users)
      .values({
        name: profile.name,
        email,
        nip: nip ?? null,
        passwordHash,
        role,
        directoryUserId: Number.isInteger(dirId) ? dirId : null,
        directoryStatus: "aktif",
      })
      .returning({ id: users.id });
    if (!created) throw new Error(`Gagal membuat pengguna ${profile.name} di Teach`);
    bump(counts, "pengguna", "dibuat");
    return created.id;
  }
  bump(counts, "pengguna", "dibuat");
  // Dry-run: id virtual negatif (lihat upsertClass) supaya penugasan
  // tetap bisa dihitung tanpa menulis.
  return Number.isInteger(dirId) ? -dirId : null;
}

async function upsertStudent(
  dbx: DbLike,
  s: DirectoryStudentRow,
  localClassId: number,
  // undefined = jenis kelamin tidak diketahui (profil gagal diambil):
  // pertahankan nilai lokal, jangan ditimpa null.
  gender: string | null | undefined,
  write: boolean,
  counts: SyncCounts,
  errors: SyncErrorEntry[],
): Promise<number | null> {
  const dirId = Number(s.sub);
  const nis = (s.nis ?? s.username ?? "").trim() || null;
  const [byDirId] = Number.isInteger(dirId)
    ? await dbx
        .select()
        .from(students)
        .where(eq(students.directoryStudentId, dirId))
        .limit(1)
    : [];
  const byNis =
    byDirId ??
    (nis
      ? (await dbx
          .select()
          .from(students)
          .where(
            and(eq(students.classId, localClassId), eq(students.nis, nis)),
          )
          .limit(1))[0]
      : undefined);
  let existing = byDirId ?? byNis;
  // NIS pusat yang mengandung karakter wildcard LIKE (% atau _) tidak
  // dipakai untuk pencocokan awalan — NIS normal hanya angka/huruf/-.
  if (!existing && nis && /^[\w-]+$/.test(nis)) {
    // Format NIS lama di Teach: "NISN/NIS-lokal" (mis. "0125774157/10127")
    // sedangkan pusat mengirim NISN saja ("0125774157"). Tanpa langkah
    // ini siswa lama tidak dikenali dan dibuatkan baris ganda — persis
    // yang terjadi pada sync sungguhan pertama (226 siswa ganda).
    // Cocokkan awalan "<nis-pusat>/" di kelas yang sama, hanya bila
    // tepat satu baris dan baris itu belum terhubung ke pusat.
    const prefixPattern = `${nis}/%`;
    const candidates = (
      await dbx
        .select()
        .from(students)
        .where(
          and(eq(students.classId, localClassId), like(students.nis, prefixPattern)),
        )
    ).filter((row) => row.directoryStudentId === null);
    if (candidates.length === 1) {
      existing = candidates[0];
    } else if (candidates.length > 1) {
      // Ambigu: jangan menebak dan jangan membuat baris ganda baru.
      errors.push({
        entitas: "siswa",
        kunci: nis,
        pesan:
          `Ada ${candidates.length} siswa lokal di kelas ini dengan NIS berawalan "${nis}/" ` +
          `(${candidates.map((r) => r.nis).join(", ")}). Tidak bisa dipastikan mana yang sama ` +
          `dengan ${s.name} dari pusat — bersihkan dulu data gandanya, lalu sync lagi.`,
      });
      bump(counts, "siswa", "gagal");
      return null;
    }
  }
  if (!existing && nis && /^\d+$/.test(nis)) {
    // Format lama lain yang ditemukan di live: NISN yang nol depannya
    // hilang (lokal "137920731", pusat "0137920731") bekas tersimpan
    // sebagai angka. Cocokkan bentuk tanpa nol depan di kelas yang
    // sama, hanya bila tepat satu baris dan belum terhubung ke pusat.
    const stripped = nis.replace(/^0+/, "");
    if (stripped && stripped !== nis) {
      const candidates = (
        await dbx
          .select()
          .from(students)
          .where(
            and(eq(students.classId, localClassId), eq(students.nis, stripped)),
          )
      ).filter((row) => row.directoryStudentId === null);
      if (candidates.length === 1) {
        existing = candidates[0];
      } else if (candidates.length > 1) {
        errors.push({
          entitas: "siswa",
          kunci: nis,
          pesan:
            `Ada ${candidates.length} siswa lokal di kelas ini dengan NIS "${stripped}" ` +
            `(nol depan hilang). Tidak bisa dipastikan mana yang sama ` +
            `dengan ${s.name} dari pusat — bersihkan dulu data gandanya, lalu sync lagi.`,
        });
        bump(counts, "siswa", "gagal");
        return null;
      }
    }
  }
  if (existing) {
    const needsUpdate =
      existing.name !== s.name ||
      existing.classId !== localClassId ||
      (gender !== undefined && existing.gender !== gender) ||
      existing.active !== true ||
      existing.directoryStudentId !== dirId ||
      (nis !== null && existing.nis !== nis);
    if (!needsUpdate) {
      bump(counts, "siswa", "dilewati");
      return existing.id;
    }
    if (write) {
      try {
        await dbx
          .update(students)
          .set({
            name: s.name,
            classId: localClassId,
            gender: (gender === undefined
              ? existing.gender
              : gender) as "L" | "P" | null,
            active: true,
            // NIS dinormalkan ke format pusat (buang akhiran "/NIS-lokal").
            nis: nis ?? existing.nis,
            directoryStudentId: Number.isInteger(dirId) ? dirId : existing.directoryStudentId,
            updatedAt: Date.now(),
          })
          .where(eq(students.id, existing.id));
      } catch (e) {
        // Mis. UNIQUE(class_id, nis) bila baris lain sudah memakai NIS
        // pusat ini: catat sebagai error per siswa, jangan crash sync.
        errors.push({
          entitas: "siswa",
          kunci: nis ?? s.username,
          pesan: `Gagal memperbarui siswa ${s.name}: ${e instanceof Error ? e.message : "kesalahan database"}. Kemungkinan ada baris ganda — jalankan skrip penggabungan siswa ganda.`,
        });
        bump(counts, "siswa", "gagal");
        return null;
      }
    }
    bump(counts, "siswa", "diperbarui");
    return existing.id;
  }
  if (write) {
    // pin_hash + login_id TIDAK disentuh sync: siswa baru belum punya
    // PIN sampai guru mengaktifkannya, seperti alur manual hari ini.
    try {
      const [created] = await dbx
        .insert(students)
        .values({
          classId: localClassId,
          nis: nis ?? null,
          name: s.name,
          gender: (gender ?? null) as "L" | "P" | null,
          active: true,
          directoryStudentId: Number.isInteger(dirId) ? dirId : null,
        })
        .returning({ id: students.id });
      if (!created) throw new Error(`Gagal membuat siswa ${s.name} di Teach`);
      bump(counts, "siswa", "dibuat");
      return created.id;
    } catch (e) {
      errors.push({
        entitas: "siswa",
        kunci: nis ?? s.username,
        pesan: `Gagal membuat siswa ${s.name}: ${e instanceof Error ? e.message : "kesalahan database"}.`,
      });
      bump(counts, "siswa", "gagal");
      return null;
    }
  }
  bump(counts, "siswa", "dibuat");
  return null;
}

// ---------------------------------------------------------------------------
// Menjalankan sync
//
// Dua jalur masuk:
// - runDirectorySync: sinkron, menunggu sampai selesai. Dipakai dry-run
//   (hasil langsung tampil, tidak mencatat run) dan tes.
// - startDirectorySync: sync penuh di LATAR BELAKANG. Request browser
//   langsung kembali dengan runId; proses sync berjalan async dan
//   hasilnya tercatat di sync_runs. Ini perbaikan 502 pertama: dulu
//   POST menunggu sync selesai di request yang sama, dan server Bun
//   (tanpa idleTimeout) memutus koneksi setelah ~10 detik sehingga
//   browser menerima Cloudflare 502 padahal sync-nya berhasil.
// ---------------------------------------------------------------------------

export type RunDirectorySyncOpts = {
  dryRun: boolean;
  triggeredBy: { id: number | null; name: string } | null;
  fetchFn?: FetchFn;
  dbx?: DbLike;
  /** Batas waktu per panggilan Directory (ms). Default env / 15 detik. */
  fetchTimeoutMs?: number;
};

/** Run "berjalan" lebih tua dari ini dianggap macet dan ditandai gagal. */
export const STALE_RUN_MS = 15 * 60 * 1000;

/**
 * Tandai run "berjalan" yang macet (proses mati/restart di tengah sync)
 * sebagai "gagal", supaya tombol sync tidak terkunci selamanya.
 * Mengembalikan jumlah run yang ditandai.
 */
export async function failStaleRuns(
  dbx: DbLike = db,
  now: number = Date.now(),
): Promise<number> {
  const stale = (await dbx.select().from(syncRuns).where(eq(syncRuns.status, "berjalan")))
    .filter((r) => r.startedAt < now - STALE_RUN_MS);
  for (const run of stale) {
    await dbx
      .update(syncRuns)
      .set({
        status: "gagal",
        errors: JSON.stringify([
          {
            entitas: "sync",
            kunci: String(run.id),
            pesan:
              "Sinkronisasi macet (tidak selesai dalam 15 menit, kemungkinan aplikasi " +
              "restart di tengah jalan) dan ditandai gagal. Data yang sudah tertulis " +
              "sebelum macet tetap ada; jalankan sinkronisasi lagi untuk melengkapinya.",
          },
        ]),
        finishedAt: now,
        updatedAt: now,
      })
      .where(eq(syncRuns.id, run.id));
  }
  return stale.length;
}

/** Run yang sedang berjalan (terbaru), atau null. */
export async function getRunningRun(dbx: DbLike = db) {
  const [run] = await dbx
    .select()
    .from(syncRuns)
    .where(eq(syncRuns.status, "berjalan"))
    .orderBy(desc(syncRuns.id))
    .limit(1);
  return run ?? null;
}

async function createRunRow(
  dbx: DbLike,
  triggeredBy: RunDirectorySyncOpts["triggeredBy"],
): Promise<number> {
  const [run] = await dbx
    .insert(syncRuns)
    .values({
      triggeredByUserId: triggeredBy?.id ?? null,
      triggeredByName: triggeredBy?.name ?? "sistem",
      mode: "full",
      status: "berjalan",
      counts: "{}",
      errors: "[]",
      lastEventId: 0,
    })
    .returning({ id: syncRuns.id });
  if (!run) throw new Error("Gagal mencatat riwayat sinkronisasi");
  return run.id;
}

function resolveCfg(opts: Pick<RunDirectorySyncOpts, "fetchTimeoutMs">) {
  const cfg = directoryConfig();
  if (opts.fetchTimeoutMs && opts.fetchTimeoutMs > 0) {
    cfg.fetchTimeoutMs = opts.fetchTimeoutMs;
  }
  return cfg;
}

/**
 * Jalankan sync secara sinkron dan tunggu hasilnya. Dry-run tidak
 * mencatat run; sync penuh mencatat run "berjalan" lalu memperbaruinya
 * jadi "selesai"/"gagal".
 */
export async function runDirectorySync(
  opts: RunDirectorySyncOpts,
): Promise<SyncReport> {
  const dbx = opts.dbx ?? db;
  const mode = opts.dryRun ? "dry_run" : "full";
  const runId = opts.dryRun ? null : await createRunRow(dbx, opts.triggeredBy);
  return executeDirectorySync({
    dbx,
    fetchFn: opts.fetchFn ?? fetch,
    cfg: resolveCfg(opts),
    mode,
    runId,
  });
}

export type StartDirectorySyncResult = {
  /** True bila run baru dimulai; false bila sudah ada yang berjalan. */
  started: boolean;
  runId: number | null;
  status: "berjalan";
  /** Waktu mulai run yang sedang berjalan (epoch ms), bila ada. */
  startedAt: number | null;
};

// Penjaga dalam proses: mencegah dua start bersamaan lolos dari cek DB
// (cek + insert tidak atomik). PM2 menjalankan satu proses Teach.
let backgroundSyncPromise: Promise<SyncReport> | null = null;

/** Untuk tes: tunggu sync latar belakang yang sedang berjalan selesai. */
export async function whenBackgroundSyncDone(): Promise<SyncReport | null> {
  return backgroundSyncPromise ? backgroundSyncPromise.catch(() => null) : null;
}

/**
 * Mulai sync penuh di latar belakang dan langsung kembali. Bila sudah
 * ada run "berjalan" yang masih segar, TIDAK memulai run baru.
 * `onFinish` dipanggil setelah sync selesai/gagal (mis. untuk log
 * aktivitas); error di dalamnya ditelan.
 */
export async function startDirectorySync(
  opts: Omit<RunDirectorySyncOpts, "dryRun"> & {
    onFinish?: (report: SyncReport) => void | Promise<void>;
  },
): Promise<StartDirectorySyncResult> {
  const dbx = opts.dbx ?? db;
  await failStaleRuns(dbx);
  const running = await getRunningRun(dbx);
  if (running || backgroundSyncPromise) {
    return {
      started: false,
      runId: running?.id ?? null,
      status: "berjalan",
      startedAt: running?.startedAt ?? null,
    };
  }
  const runId = await createRunRow(dbx, opts.triggeredBy);
  const promise = executeDirectorySync({
    dbx,
    fetchFn: opts.fetchFn ?? fetch,
    cfg: resolveCfg(opts),
    mode: "full",
    runId,
  });
  backgroundSyncPromise = promise;
  // WAJIB tertangkap: error latar belakang tidak boleh menjadi unhandled
  // rejection yang mematikan proses Bun. executeDirectorySync sendiri
  // sudah menangkap error sync dan mencatatnya sebagai run "gagal";
  // catch ini jaring pengaman terakhir (mis. DB gagal ditulis).
  promise
    .then(async (report) => {
      try {
        await opts.onFinish?.(report);
      } catch {
        // Log aktivitas gagal tidak boleh mengganggu apa pun.
      }
    })
    .catch(async (e) => {
      try {
        await dbx
          .update(syncRuns)
          .set({
            status: "gagal",
            errors: JSON.stringify([
              {
                entitas: "sync",
                kunci: String(runId),
                pesan: `Sinkronisasi latar belakang gagal: ${e instanceof Error ? e.message : "kesalahan tidak dikenal"}.`,
              },
            ]),
            finishedAt: Date.now(),
            updatedAt: Date.now(),
          })
          .where(eq(syncRuns.id, runId));
      } catch {
        // DB pun tidak bisa ditulis — tidak ada lagi yang bisa dilakukan
        // di sini; run akan ditandai gagal oleh failStaleRuns nanti.
      }
    })
    .finally(() => {
      if (backgroundSyncPromise === promise) backgroundSyncPromise = null;
    });
  const [run] = await dbx.select().from(syncRuns).where(eq(syncRuns.id, runId)).limit(1);
  return { started: true, runId, status: "berjalan", startedAt: run?.startedAt ?? null };
}

async function executeDirectorySync(args: {
  dbx: DbLike;
  fetchFn: FetchFn;
  cfg: ReturnType<typeof directoryConfig>;
  mode: "full" | "dry_run";
  runId: number | null;
}): Promise<SyncReport> {
  const { dbx, fetchFn, cfg, mode, runId } = args;
  const counts: SyncCounts = {};
  const errors: SyncErrorEntry[] = [];

  const finish = async (status: "selesai" | "gagal"): Promise<SyncReport> => {
    if (runId !== null) {
      await dbx
        .update(syncRuns)
        .set({
          status,
          counts: JSON.stringify(counts),
          errors: JSON.stringify(errors),
          finishedAt: Date.now(),
          updatedAt: Date.now(),
        })
        .where(eq(syncRuns.id, runId));
    }
    return { mode, status, counts, errors, lastEventId: 0, runId };
  };

  let token: string;
  try {
    token = await requestDirectoryToken(cfg, fetchFn);
  } catch (e) {
    const message =
      e instanceof Error ? e.message : "Gagal meminta token Directory.";
    errors.push({ entitas: "token", kunci: cfg.clientId, pesan: message });
    return finish("gagal");
  }

  const write = mode === "full";
  try {
    // 0) Identitas sekolah pusat (nama + teks footer) untuk tampilan
    // (GET /api/directory/school, GezyLogin 1.35.0). Best-effort:
    // pusat lama yang belum punya endpoint ini (404) tidak boleh
    // menggagalkan sync data master — tampilan tetap memakai cache
    // terakhir/bawaan. Dry-run tidak menulis cache.
    if (write) {
      try {
        const schoolBody = await directoryGet(
          cfg,
          token,
          "/api/directory/school",
          fetchFn,
        );
        const { noteCentralSchoolIdentity, parseSchoolIdentityResponse } =
          await import("./school-name.service");
        await noteCentralSchoolIdentity(
          parseSchoolIdentityResponse(schoolBody),
          { dbx },
        );
      } catch {
        // Sengaja ditelan — lihat komentar di atas.
      }
    }

    // 1) Periode aktif -> default tahun ajaran + semester Teach.
    const { period } = await directoryGet(
      cfg,
      token,
      "/api/directory/periods/active",
      fetchFn,
    );
    if (!period) {
      errors.push({
        entitas: "periode",
        kunci: "-",
        pesan: "Tidak ada periode aktif di GezyLogin — isi dulu Data Master di Panel Admin GezyLogin.",
      });
      return finish("gagal");
    }
    await upsertPeriod(dbx, period, write, counts);
    const academicYear: string = period.academic_year;

    // 2) Mapel.
    const { subjects: dirSubjects } = await directoryGet(
      cfg,
      token,
      "/api/directory/subjects?active=0",
      fetchFn,
    );
    for (const s of dirSubjects as DirectorySubject[]) {
      await upsertSubject(dbx, s, write, counts);
    }

    // 3) Kelas (periode aktif). Wali DILEWATI: Teach belum punya kolom
    // wali dan live mentor_assignments = 0 — dicatat sebagai batasan.
    const { classes: dirClasses } = await directoryGet(
      cfg,
      token,
      `/api/directory/classes?period_id=${period.id}`,
      fetchFn,
    );
    const classMap = new Map<number, number>(); // directory class id -> local class id
    for (const c of dirClasses as DirectoryClass[]) {
      const localId = await upsertClass(dbx, c, academicYear, write, counts);
      if (localId !== null) classMap.set(c.id, localId);
    }

    // 4) Guru: /teachers memberi penugasan (NIP + nama + username);
    // profil lengkap (email, peran, status, jenis kelamin) diambil per
    // guru lewat /users/:sub — email HANYA ada di identities (audit §5).
    const { teachers: dirTeachers } = await directoryGet(
      cfg,
      token,
      `/api/directory/teachers?period_id=${period.id}`,
      fetchFn,
    );
    // directory user id -> id lokal Teach (atau id virtual negatif saat
    // dry-run). Dipakai langkah penugasan di bawah.
    const teacherLocalIds = new Map<number, number>();
    // Profil diambil paralel (batas 10) — berurutan, puluhan guru bisa
    // ikut memperpanjang sync sampai melewati batas waktu Cloudflare.
    // Upsert tetap berurutan supaya tidak berebut SQLite.
    const teacherProfiles = await mapPool(
      dirTeachers as DirectoryTeacherRow[],
      10,
      async (t) => {
        const dirUserId = Number(t.sub);
        try {
          const res = await directoryGet(
            cfg,
            token,
            `/api/directory/users/${dirUserId}`,
            fetchFn,
          );
          return { dirUserId, profile: res.user as DirectoryUserProfile };
        } catch (e) {
          // Profil tidak bisa dibaca (termasuk timeout): catat errornya,
          // lalu pakai data penugasan apa adanya supaya satu profil yang
          // menggantung tidak menggagalkan seluruh sync.
          errors.push({
            entitas: "pengguna",
            kunci: t.username,
            pesan: `Profil guru ${t.name} tidak bisa diambil dari Directory (${e instanceof Error ? e.message : "gagal"}). Data penugasan dipakai apa adanya; email/peran mungkin belum mutakhir.`,
          });
          return {
            dirUserId,
            profile: {
              sub: t.sub,
              name: t.name,
              username: t.username,
              roles: ["guru"],
              identities: t.nip ? [{ type: "NIP", value: t.nip }] : [],
            } as DirectoryUserProfile,
          };
        }
      },
    );
    for (const { dirUserId, profile } of teacherProfiles) {
      const localId = await upsertTeacher(dbx, profile, write, counts, errors);
      if (localId !== null) teacherLocalIds.set(dirUserId, localId);
    }

    // 5) Siswa per kelas + nonaktifkan enrolmen yang sudah berakhir.
    // Daftar siswa tiap kelas diambil paralel (batas 8), lalu profil
    // (jenis kelamin) tiap siswa diambil paralel (batas 10). Berurutan,
    // 786 siswa = ratusan panggilan dan melewati batas waktu Cloudflare
    // (~100 detik, 504). Upsert tetap berurutan.
    const classStudentLists = await mapPool(
      dirClasses as DirectoryClass[],
      8,
      async (c) => {
        const localClassId = classMap.get(c.id);
        if (localClassId === undefined) {
          return { localClassId: null as number | null, rows: [] as DirectoryStudentRow[] };
        }
        try {
          const { students: rows } = await directoryGet(
            cfg,
            token,
            `/api/directory/classes/${c.id}/students`,
            fetchFn,
          );
          return { localClassId, rows: rows as DirectoryStudentRow[] };
        } catch (e) {
          // Satu kelas gagal diambil (termasuk timeout) tidak boleh
          // menggagalkan sync kelas lain; catat dan lanjutkan.
          errors.push({
            entitas: "siswa",
            kunci: c.code,
            pesan: `Daftar siswa kelas ${c.name} tidak bisa diambil dari Directory (${e instanceof Error ? e.message : "gagal"}). Siswa kelas ini dilewati pada sync ini.`,
          });
          return { localClassId, rows: [] as DirectoryStudentRow[] };
        }
      },
    );
    const studentJobs: { s: DirectoryStudentRow; localClassId: number }[] = [];
    for (const { localClassId, rows } of classStudentLists) {
      if (localClassId === null) continue;
      for (const s of rows) studentJobs.push({ s, localClassId });
    }
    const genders = await mapPool(studentJobs, 10, async ({ s }) => {
      try {
        const res = await directoryGet(
          cfg,
          token,
          `/api/directory/users/${s.sub}`,
          fetchFn,
        );
        return (res.user as DirectoryUserProfile).jenis_kelamin ?? null;
      } catch (e) {
        // Profil menggantung/gagal: catat, siswa tetap disinkronkan dan
        // jenis kelamin lokal dipertahankan (undefined = tidak diketahui).
        errors.push({
          entitas: "siswa",
          kunci: s.nis ?? s.username,
          pesan: `Profil siswa ${s.name} tidak bisa diambil dari Directory (${e instanceof Error ? e.message : "gagal"}). Jenis kelamin lokal dipertahankan.`,
        });
        return undefined;
      }
    });
    for (let i = 0; i < studentJobs.length; i++) {
      const job = studentJobs[i] as { s: DirectoryStudentRow; localClassId: number };
      await upsertStudent(
        dbx,
        job.s,
        job.localClassId,
        genders[i],
        write,
        counts,
        errors,
      );
    }
    // Enrolmen yang sudah ditutup (left_at terisi) -> siswa nonaktif.
    const { enrollments } = await directoryGet(
      cfg,
      token,
      `/api/directory/student-enrollments?period_id=${period.id}`,
      fetchFn,
    );
    for (const e of enrollments as DirectoryEnrollmentRow[]) {
      if (!e.left_at) continue;
      const [local] = await dbx
        .select()
        .from(students)
        .where(eq(students.directoryStudentId, e.student_user_id))
        .limit(1);
      if (local && local.active) {
        if (write) {
          await dbx
            .update(students)
            .set({ active: false, updatedAt: Date.now() })
            .where(eq(students.id, local.id));
        }
        bump(counts, "siswa", "diperbarui");
      }
    }

    // 6) Penugasan guru -> tabel directory_teacher_assignments ("benih
    // jadwal", bukan schedules: Directory tidak punya hari/jam/ruang).
    const { assignments } = await directoryGet(
      cfg,
      token,
      `/api/directory/teacher-assignments?period_id=${period.id}`,
      fetchFn,
    );
    const seenAssignmentIds = new Set<number>();
    for (const a of assignments as DirectoryAssignmentRow[]) {
      seenAssignmentIds.add(a.id);
      const teacherLocalId =
        teacherLocalIds.get(a.teacher_user_id) ??
        (await dbx
          .select()
          .from(users)
          .where(eq(users.directoryUserId, a.teacher_user_id))
          .limit(1))[0]?.id;
      const localClassId = classMap.get(a.class_id);
      if (teacherLocalId === undefined || localClassId === undefined) {
        errors.push({
          entitas: "penugasan",
          kunci: String(a.id),
          pesan: `Penugasan ${a.id} dilewati: guru atau kelas belum tersinkron di Teach.`,
        });
        bump(counts, "penugasan", "gagal");
        continue;
      }
      const subjectName = subjectCodeToTeachName(
        a.subject_code,
        (dirSubjects as DirectorySubject[]).find(
          (s) => s.code === a.subject_code,
        )?.name,
      );
      const [existing] = await dbx
        .select()
        .from(directoryTeacherAssignments)
        .where(
          eq(
            directoryTeacherAssignments.directoryAssignmentId,
            a.id,
          ),
        )
        .limit(1);
      const semester = semesterToTeach(period.semester) ?? "1";
      if (existing) {
        if (
          existing.teacherUserId !== teacherLocalId ||
          existing.classId !== localClassId ||
          existing.subjectCode !== a.subject_code ||
          existing.subjectName !== subjectName ||
          existing.academicYear !== academicYear ||
          existing.semester !== semester
        ) {
          if (write) {
            await dbx
              .update(directoryTeacherAssignments)
              .set({
                teacherUserId: teacherLocalId,
                classId: localClassId,
                subjectCode: a.subject_code,
                subjectName,
                academicYear,
                semester,
                updatedAt: Date.now(),
              })
              .where(eq(directoryTeacherAssignments.id, existing.id));
          }
          bump(counts, "penugasan", "diperbarui");
        } else {
          bump(counts, "penugasan", "dilewati");
        }
        continue;
      }
      if (write) {
        await dbx.insert(directoryTeacherAssignments).values({
          directoryAssignmentId: a.id,
          teacherUserId: teacherLocalId,
          classId: localClassId,
          subjectCode: a.subject_code,
          subjectName,
          academicYear,
          semester,
        });
      }
      bump(counts, "penugasan", "dibuat");
    }
    // Hapus penugasan periode ini yang sudah tidak ada di pusat. Aman:
    // hanya tabel penugasan ini yang dihapus — tidak ada data khas
    // aplikasi (jurnal/nilai/absensi) yang bergantung padanya.
    if (write) {
      const stale = await dbx
        .select()
        .from(directoryTeacherAssignments)
        .where(
          and(
            eq(directoryTeacherAssignments.academicYear, academicYear),
            eq(
              directoryTeacherAssignments.semester,
              semesterToTeach(period.semester) ?? "1",
            ),
          ),
        );
      for (const row of stale) {
        if (!seenAssignmentIds.has(row.directoryAssignmentId)) {
          await dbx
            .delete(directoryTeacherAssignments)
            .where(eq(directoryTeacherAssignments.id, row.id));
        }
      }
    }

    return finish("selesai");
  } catch (e) {
    const message =
      e instanceof Error ? e.message : "Terjadi kesalahan saat sinkronisasi.";
    errors.push({ entitas: "sync", kunci: "-", pesan: message });
    return finish("gagal");
  }
}

/** Daftar riwayat sync (terbaru dulu) untuk halaman admin. */
export async function listSyncRuns(limit = 20) {
  const rows = await db
    .select()
    .from(syncRuns)
    .orderBy(desc(syncRuns.id))
    .limit(limit);
  return rows.map((r) => ({
    ...r,
    counts: JSON.parse(r.counts) as SyncCounts,
    errors: JSON.parse(r.errors) as SyncErrorEntry[],
  }));
}
