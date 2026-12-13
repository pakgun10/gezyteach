import { eq } from "drizzle-orm";
import { db } from "../db";
import { schoolProfiles } from "../db/schema";
import {
  directoryConfig,
  directoryGet,
  requestDirectoryToken,
} from "./directory-sync.service";

/**
 * Identitas sekolah pusat GezyLogin untuk tampilan GezyTeach:
 * nama sekolah (1.2.0) + teks footer (1.3.0).
 *
 * Sumber: GET /api/directory/school di GezyLogin dengan token
 * client_credentials klien confidential scope directory:read — pola
 * token yang sama persis dengan sinkronisasi Directory dan pengalih
 * aplikasi (secret GEZYLOGIN_CLIENT_SECRET hanya di server, tidak
 * pernah dikirim ke browser/dicatat di log). Respons:
 * {"name": "...", "footer_text": "..."}. Endpoint aplikasi pengalih
 * juga memuat school:{name, footer_text}; keduanya ikut dicatat
 * lewat noteCentralSchoolIdentity.
 *
 * Cache persisten: kolom central_school_name (migrasi aditif 0012)
 * dan central_footer_text (migrasi aditif 0013) di baris tunggal
 * school_profiles, dengan satu waktu ambil bersama
 * central_school_name_fetched_at. SENGAJA terpisah dari school_name:
 * kolom itu sumber kop dokumen cetak resmi (laporan jurnal/absensi)
 * yang diatur admin di menu Data Sekolah — identitas pusat hanya
 * untuk tampilan layar (header/sidebar/footer/login) dan tidak
 * mengubah sumber kop cetak.
 *
 * Aturan tampil (tidak pernah kosong, per kolom sendiri-sendiri):
 *   nilai pusat terakhir yang berhasil diambil -> bawaan
 *   (DEFAULT_SCHOOL_NAME / DEFAULT_FOOTER_TEXT) bila belum pernah
 *   berhasil. Pusat gagal dihubungi atau mengirim kolom kosong
 *   tidak mengosongkan tampilan: kolom itu tetap memakai cache
 *   terakhir/bawaan, kolom lain yang terisi tetap diperbarui.
 *
 * Penyegaran: saat Sinkronisasi Directory (di dalam sync, memakai
 * token sync), saat login guru/siswa/SSO berhasil, berkala lewat
 * middleware index.ts bila cache sudah basi, dan dari respons
 * pengalih aplikasi. Semua jalur penyegaran anti-gagal: kegagalan
 * ditelan dan tampilan tetap memakai cache terakhir/bawaan.
 */

/** Bawaan sebelum nama pusat pernah berhasil diambil. */
export const DEFAULT_SCHOOL_NAME = "SMPN 1 Punggur";

/** Bawaan baris pertama footer sebelum teks pusat pernah diambil. */
export const DEFAULT_FOOTER_TEXT =
  "© 2026 GezyTech App · Dikembangkan oleh PakGun";

/** Cache dianggap basi sesudah 6 jam; middleware menyegarkan di latar. */
export const SCHOOL_NAME_TTL_MS = 6 * 60 * 60_000;
/** Jeda minimum antarpercobaan ambil ke pusat (anti badai saat pusat mati). */
export const SCHOOL_NAME_ATTEMPT_INTERVAL_MS = 5 * 60_000;
/** Panggilan latar harus cepat; identitas sekolah tidak boleh menahan halaman. */
const FETCH_TIMEOUT_CAP_MS = 4_000;
const NAME_MAX_LENGTH = 200;
const FOOTER_MAX_LENGTH = 300;

type DbLike = typeof db;

/** Identitas pusat hasil normalisasi; null = kolom tidak dikirim/kosong. */
export type CentralSchoolIdentity = {
  name: string | null;
  footerText: string | null;
};

// Cache dalam proses untuk render sinkron (Layout/Sidebar/footer).
// Nilai persistennya di DB; memori ini dimuat sekali oleh
// ensureSchoolNameLoaded (middleware) lalu diperbarui tiap penyegaran.
let memoryName: string | null = null;
let memoryFooterText: string | null = null;
let memoryFetchedAt: number | null = null;
let persistedName: string | null = null;
let persistedFooterText: string | null = null;
let loaded = false;
let loadPromise: Promise<void> | null = null;
let lastAttemptAt = 0;
let refreshPromise: Promise<string> | null = null;

/** Untuk tes: kosongkan cache dalam proses (DB tidak disentuh). */
export function resetSchoolNameCacheForTests(): void {
  memoryName = null;
  memoryFooterText = null;
  memoryFetchedAt = null;
  persistedName = null;
  persistedFooterText = null;
  loaded = false;
  loadPromise = null;
  lastAttemptAt = 0;
  refreshPromise = null;
}

/**
 * Nama sekolah untuk ditampilkan sekarang (sinkron, untuk komponen).
 * Cache pusat terakhir bila ada, selain itu bawaan — tidak pernah kosong.
 */
export function getDisplaySchoolName(): string {
  return memoryName?.trim() || DEFAULT_SCHOOL_NAME;
}

/**
 * Teks baris pertama footer untuk ditampilkan sekarang (sinkron).
 * Cache pusat terakhir bila ada, selain itu bawaan — tidak pernah kosong.
 */
export function getDisplayFooterText(): string {
  return memoryFooterText?.trim() || DEFAULT_FOOTER_TEXT;
}

function cleanText(raw: unknown, maxLength: number): string | null {
  const text = typeof raw === "string" ? raw.trim() : "";
  return text ? text.slice(0, maxLength) : null;
}

/**
 * Normalisasi respons pusat secara defensif: menerima
 * {"name": "...", "footer_text": "..."} (endpoint /school) maupun
 * {"school": {"name": "...", "footer_text": "..."}} (endpoint
 * aplikasi pengalih). Kolom kosong/bukan teks -> null per kolom,
 * supaya satu kolom kosong tidak menimpa cache kolom itu.
 */
export function parseSchoolIdentityResponse(
  body: unknown,
): CentralSchoolIdentity {
  if (!body || typeof body !== "object") {
    return { name: null, footerText: null };
  }
  const row = body as Record<string, unknown>;
  const school =
    row.school && typeof row.school === "object"
      ? (row.school as Record<string, unknown>)
      : null;
  return {
    name:
      cleanText(row.name, NAME_MAX_LENGTH) ??
      cleanText(school?.name, NAME_MAX_LENGTH),
    footerText:
      cleanText(row.footer_text, FOOTER_MAX_LENGTH) ??
      cleanText(school?.footer_text, FOOTER_MAX_LENGTH),
  };
}

/** Nama saja dari respons pusat (lihat parseSchoolIdentityResponse). */
export function parseSchoolNameResponse(body: unknown): string | null {
  return parseSchoolIdentityResponse(body).name;
}

/** Teks footer saja dari respons pusat (lihat parseSchoolIdentityResponse). */
export function parseFooterTextResponse(body: unknown): string | null {
  return parseSchoolIdentityResponse(body).footerText;
}

/**
 * Muat cache persisten dari DB ke memori (sekali). Dipanggil middleware
 * sebelum render supaya halaman pertama sesudah restart sudah memakai
 * identitas pusat terakhir, bukan bawaan. Gagal baca (mis. migrasi
 * 0012/0013 belum dijalankan di VPS) ditelan: tampilan memakai bawaan
 * dan pemuatan dicoba lagi pada permintaan berikutnya.
 */
export async function ensureSchoolNameLoaded(
  dbx: DbLike = db,
): Promise<string> {
  if (loaded) return getDisplaySchoolName();
  loadPromise ??= (async () => {
    try {
      const [row] = await dbx
        .select({
          centralSchoolName: schoolProfiles.centralSchoolName,
          centralFooterText: schoolProfiles.centralFooterText,
          centralSchoolNameFetchedAt:
            schoolProfiles.centralSchoolNameFetchedAt,
        })
        .from(schoolProfiles)
        .where(eq(schoolProfiles.id, 1))
        .limit(1);
      const name = row?.centralSchoolName?.trim();
      if (name) {
        memoryName = name;
        persistedName = name;
      }
      const footerText = row?.centralFooterText?.trim();
      if (footerText) {
        memoryFooterText = footerText;
        persistedFooterText = footerText;
      }
      if (row) {
        memoryFetchedAt = row.centralSchoolNameFetchedAt ?? null;
      }
      loaded = true;
    } catch {
      // DB/kolom belum siap: jangan tandai loaded, coba lagi nanti.
    } finally {
      loadPromise = null;
    }
  })();
  await loadPromise;
  return getDisplaySchoolName();
}

/**
 * Catat identitas sekolah dari pusat: perbarui memori seketika dan
 * simpan persisten ke school_profiles (upsert baris 1; kolom lain —
 * termasuk school_name kop cetak — tidak disentuh). Kolom yang
 * kosong/tidak dikirim tidak menimpa cache kolom itu. Gagal simpan
 * ditelan, memori tetap memakai nilai baru sampai restart.
 */
export async function noteCentralSchoolIdentity(
  identity: Partial<CentralSchoolIdentity>,
  opts: { dbx?: DbLike; now?: number } = {},
): Promise<{ name: string; footerText: string }> {
  const name = cleanText(identity.name, NAME_MAX_LENGTH);
  const footerText = cleanText(identity.footerText, FOOTER_MAX_LENGTH);
  const display = () => ({
    name: getDisplaySchoolName(),
    footerText: getDisplayFooterText(),
  });
  if (!name && !footerText) return display();
  const now = opts.now ?? Date.now();
  const changed =
    (name !== null && name !== persistedName) ||
    (footerText !== null && footerText !== persistedFooterText);
  if (name) memoryName = name;
  if (footerText) memoryFooterText = footerText;
  memoryFetchedAt = now;
  loaded = true;
  if (changed) {
    try {
      const dbx = opts.dbx ?? db;
      const values: {
        centralSchoolName?: string;
        centralFooterText?: string;
        centralSchoolNameFetchedAt: number;
      } = { centralSchoolNameFetchedAt: now };
      if (name) values.centralSchoolName = name;
      if (footerText) values.centralFooterText = footerText;
      await dbx
        .insert(schoolProfiles)
        .values({ id: 1, ...values })
        .onConflictDoUpdate({
          target: [schoolProfiles.id],
          set: { ...values, updatedAt: now },
        });
      if (name) persistedName = name;
      if (footerText) persistedFooterText = footerText;
    } catch {
      // Persisten gagal (mis. migrasi belum jalan): memori tetap benar.
    }
  }
  return display();
}

/** Catat nama sekolah dari pusat saja (bungkus noteCentralSchoolIdentity). */
export async function noteCentralSchoolName(
  rawName: string | null | undefined,
  opts: { dbx?: DbLike; now?: number } = {},
): Promise<string> {
  const { name } = await noteCentralSchoolIdentity(
    { name: rawName ?? null },
    opts,
  );
  return name;
}

/** Catat teks footer dari pusat saja (bungkus noteCentralSchoolIdentity). */
export async function noteCentralFooterText(
  rawFooterText: string | null | undefined,
  opts: { dbx?: DbLike; now?: number } = {},
): Promise<string> {
  const { footerText } = await noteCentralSchoolIdentity(
    { footerText: rawFooterText ?? null },
    opts,
  );
  return footerText;
}

/**
 * Ambil identitas sekolah (nama + teks footer) dari endpoint pusat dan
 * catat. Tidak pernah melempar: pusat gagal/tanpa secret/respons aneh
 * -> tampilan tetap cache terakhir atau bawaan. Mengembalikan nama
 * tampil (kontrak lama); teks footer dibaca lewat getDisplayFooterText.
 */
export async function refreshSchoolNameFromCenter(
  opts: { fetchFn?: typeof fetch; now?: number; dbx?: DbLike } = {},
): Promise<string> {
  const cfg = directoryConfig();
  if (!cfg.clientSecret) return getDisplaySchoolName();
  const fetchFn = opts.fetchFn ?? fetch;
  const fastCfg = {
    ...cfg,
    fetchTimeoutMs: Math.min(cfg.fetchTimeoutMs, FETCH_TIMEOUT_CAP_MS),
  };
  try {
    const token = await requestDirectoryToken(fastCfg, fetchFn);
    const body = await directoryGet(
      fastCfg,
      token,
      "/api/directory/school",
      fetchFn,
    );
    const identity = parseSchoolIdentityResponse(body);
    if (!identity.name && !identity.footerText) {
      return getDisplaySchoolName();
    }
    const { name } = await noteCentralSchoolIdentity(identity, {
      dbx: opts.dbx,
      now: opts.now,
    });
    return name;
  } catch {
    return getDisplaySchoolName();
  }
}

/**
 * Segarkan di latar belakang bila perlu (berkala/login). Tanpa force:
 * hanya bila cache basi (> TTL) atau belum pernah diambil. Dengan
 * force (login berhasil): tetap dibatasi jeda antarpercobaan supaya
 * pusat yang mati tidak dipukul tiap login. Tidak pernah melempar dan
 * tidak menahan pemanggil.
 */
export function refreshSchoolNameInBackground(
  opts: { force?: boolean; now?: number } = {},
): void {
  const now = opts.now ?? Date.now();
  if (refreshPromise) return;
  if (now - lastAttemptAt < SCHOOL_NAME_ATTEMPT_INTERVAL_MS) return;
  const stale =
    memoryFetchedAt == null || now - memoryFetchedAt > SCHOOL_NAME_TTL_MS;
  if (!opts.force && !stale) return;
  lastAttemptAt = now;
  refreshPromise = refreshSchoolNameFromCenter({ now })
    .catch(() => getDisplaySchoolName())
    .finally(() => {
      refreshPromise = null;
    });
}
