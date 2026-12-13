import {
  directoryConfig,
  directoryGet,
  requestDirectoryToken,
} from "./directory-sync.service";
import {
  noteCentralSchoolIdentity,
  parseSchoolIdentityResponse,
} from "./school-name.service";

/**
 * Pengalih aplikasi Gezy di header GezyTeach.
 *
 * Guru membuka 3–4 klien Gezy sekaligus di HP; tombol grid "Aplikasi"
 * di header membuka panel berisi aplikasi Gezy yang boleh dipakai
 * pengguna ini, supaya berpindah aplikasi tidak perlu kembali ke
 * Portal dulu.
 *
 * Sumber data: endpoint pusat GezyLogin
 *   GET /api/directory/users/:sub/apps
 * dengan token client_credentials (scope directory:read) — pola yang
 * sama persis dengan sinkronisasi Directory (directory-sync.service):
 * secret klien gezyteach dibaca dari env GEZYLOGIN_CLIENT_SECRET dan
 * token hanya hidup di server. Browser hanya menerima daftar aplikasi
 * (client_id, nama, ikon, href) lewat /api/app-switcher; secret dan
 * token TIDAK PERNAH dikirim ke browser dan tidak dicatat di log.
 *
 * `sub` adalah id pengguna di GezyLogin: untuk guru dari
 * users.directory_user_id (diisi sync, atau dari klaim sub saat login
 * SSO — lihat sso.service), untuk siswa dari
 * students.directory_student_id (diisi sync). Pengguna lokal tanpa
 * pemetaan pusat tidak punya sub -> panel hanya menampilkan tautan
 * Portal. Kegagalan apa pun (pusat mati, secret kosong, respons aneh)
 * juga berujung sama: fallback Portal, halaman tidak pernah error
 * gara-gara pengalih aplikasi.
 */

/** Satu aplikasi Gezy seperti dikembalikan endpoint pusat. */
export type GezyApp = {
  clientId: string;
  name: string;
  /** Ikon dari pusat: URL gambar, emoji/teks pendek, atau null. */
  icon: string | null;
  sortOrder: number;
  href: string;
  ssoReady: boolean;
  /** True untuk aplikasi yang sedang dibuka (gezyteach). */
  current: boolean;
};

/** Cache daftar per pengguna: singkat saja, akses aplikasi bisa berubah. */
export const APP_SWITCHER_CACHE_TTL_MS = 60_000;
/**
 * Cache token client_credentials. Token Directory berlaku 15 menit;
 * dipakai ulang 10 menit supaya membuka panel tidak selalu meminta
 * token baru. Bila panggilan aplikasi ditolak (mis. token ternyata
 * sudah tidak berlaku), cache token dibuang.
 */
const TOKEN_CACHE_TTL_MS = 10 * 60_000;
/** Panel header harus terasa cepat: batas panggilan ke pusat 4 detik. */
const FETCH_TIMEOUT_CAP_MS = 4_000;

type CacheEntry = { expiresAt: number; apps: GezyApp[] };
const appsCache = new Map<string, CacheEntry>();
let tokenCache: { expiresAt: number; token: string } | null = null;

/** Kosongkan cache (untuk tes). */
export function clearAppSwitcherCache(): void {
  appsCache.clear();
  tokenCache = null;
}

/** URL Portal GezyLogin (fallback panel). Mengikuti GEZYLOGIN_BASE_URL. */
export function portalUrl(): string {
  return `${directoryConfig().baseUrl}/portal`;
}

function isSafeHref(href: string): boolean {
  try {
    const url = new URL(href);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

function toBoolean(value: unknown): boolean {
  return value === true || value === 1 || value === "1" || value === "true";
}

/**
 * Normalisasi respons endpoint pusat secara defensif: menerima array
 * langsung `[{...}]` atau terbungkus `{ apps: [...] }`. Baris yang
 * tidak lengkap (tanpa client_id/nama/href http(s)) dibuang, client_id
 * ganda diambil yang pertama, urutan mengikuti sort_order lalu nama.
 */
export function parseAppsResponse(
  body: unknown,
  currentClientId: string,
): GezyApp[] {
  const raw: unknown[] = Array.isArray(body)
    ? body
    : Array.isArray((body as { apps?: unknown })?.apps)
      ? ((body as { apps: unknown[] }).apps as unknown[])
      : [];

  const seen = new Set<string>();
  const apps: GezyApp[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const clientId = String(row.client_id ?? "").trim();
    const name = String(row.name ?? "").trim();
    const href = String(row.href ?? "").trim();
    if (!clientId || !name || !isSafeHref(href)) continue;
    if (seen.has(clientId)) continue;
    seen.add(clientId);
    const iconRaw = row.icon == null ? "" : String(row.icon).trim();
    const sortOrder = Number(row.sort_order);
    apps.push({
      clientId,
      name,
      icon: iconRaw || null,
      sortOrder: Number.isFinite(sortOrder) ? sortOrder : 0,
      href,
      ssoReady: toBoolean(row.sso_ready),
      current: clientId === currentClientId,
    });
  }
  apps.sort(
    (a, b) =>
      a.sortOrder - b.sortOrder || a.name.localeCompare(b.name, "id"),
  );
  return apps;
}

/**
 * Daftar aplikasi untuk satu pengguna pusat (`sub`).
 *
 * Mengembalikan null bila daftar tidak bisa didapat (tanpa sub, secret
 * belum diisi, pusat menolak/tidak menjawab, respons kosong) —
 * pemanggil menampilkan fallback Portal. Tidak pernah melempar error.
 */
export async function getAppsForSub(
  sub: string | number | null | undefined,
  opts: { fetchFn?: typeof fetch; now?: number } = {},
): Promise<GezyApp[] | null> {
  const subText = sub == null ? "" : String(sub).trim();
  if (!subText) return null;

  const now = opts.now ?? Date.now();
  const cached = appsCache.get(subText);
  if (cached && cached.expiresAt > now) return cached.apps;

  const cfg = directoryConfig();
  if (!cfg.clientSecret) return null;
  const fetchFn = opts.fetchFn ?? fetch;
  const fastCfg = {
    ...cfg,
    fetchTimeoutMs: Math.min(cfg.fetchTimeoutMs, FETCH_TIMEOUT_CAP_MS),
  };

  try {
    let token: string;
    if (tokenCache && tokenCache.expiresAt > now) {
      token = tokenCache.token;
    } else {
      token = await requestDirectoryToken(fastCfg, fetchFn);
      tokenCache = { token, expiresAt: now + TOKEN_CACHE_TTL_MS };
    }
    const body = await directoryGet(
      fastCfg,
      token,
      `/api/directory/users/${encodeURIComponent(subText)}/apps`,
      fetchFn,
    );
    // Respons apps juga memuat school:{name, footer_text}: catat
    // sebagai cache identitas sekolah tampilan, anti-gagal.
    await noteCentralSchoolIdentity(parseSchoolIdentityResponse(body));
    const apps = parseAppsResponse(body, cfg.clientId);
    if (apps.length === 0) return null;
    appsCache.set(subText, {
      apps,
      expiresAt: now + APP_SWITCHER_CACHE_TTL_MS,
    });
    return apps;
  } catch {
    // Token mungkin sudah tidak berlaku / pusat bermasalah: buang cache
    // token supaya percobaan berikutnya meminta token segar. Panel
    // tetap tampil dengan fallback Portal.
    tokenCache = null;
    return null;
  }
}
