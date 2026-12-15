import { createHmac, timingSafeEqual } from "node:crypto";
import { and, asc, eq, isNotNull } from "drizzle-orm";
import { db } from "../db";
import { directorySyncState, syncRuns } from "../db/schema";
import { logActivity } from "./activity-log.service";
import {
  directoryConfig,
  directoryGet,
  requestDirectoryToken,
  startDirectorySync,
  whenBackgroundSyncDone,
  DirectorySyncError,
  type SyncReport,
} from "./directory-sync.service";

/**
 * Sinkronisasi OTOMATIS data master GezyLogin -> GezyTeach (1.4.0),
 * sisi klien. Logika menerapkan data TIDAK ditulis ulang: jalur ini
 * hanya memutuskan KAPAN, lalu memakai startDirectorySync yang sama
 * dengan tombol manual (upsert idempotent, Baris Gagal per entitas,
 * riwayat sync_runs, yang hilang dari pusat tidak dihapus).
 *
 * Kontrak pusat (tetap):
 * - GET  /api/directory/version     -> { version, changed_at }
 * - POST /api/directory/sync-status -> laporan { version, status,
 *   failed_rows, message, duration_ms, trigger } dengan token
 *   client_credentials scope directory:read yang sama dengan
 *   Directory API. Laporan bersifat best effort: gagal melapor tidak
 *   menggagalkan sinkronisasi dan tidak di-retry beruntun.
 * - Ketukan webhook pusat ke POST /api/directory-sync/knock di klien
 *   ini HANYA sinyal: klien lalu cek versi + tarik data dengan
 *   kredensialnya sendiri (lihat routes/directory-auto-sync.ts).
 *
 * Aturan:
 * - Gerbang awal: otomatis hanya menerapkan sesudah pernah ada
 *   sinkronisasi manual berhasil (riwayat sync_runs mode 'full'
 *   status 'selesai' berpemicu pengguna, atau manual selesai sesudah
 *   1.4.0). Sebelum itu status 'menunggu sinkronisasi awal manual',
 *   tidak menerapkan apa pun, dan status 'menunggu' dilaporkan ke
 *   pusat sekali per versi pusat (tidak spam).
 * - Saklar Otomatis/Manual di halaman Sinkronisasi admin (bawaan
 *   Otomatis). Mode Manual mematikan penerapan dari penjadwal +
 *   ketukan; cek versi tetap mencatat versi yang tersedia.
 * - Env GEZYLOGIN_AUTO_SYNC=0 mematikan penjadwal dan penerapan
 *   ketukan (saklar darurat).
 * - Penjadwal: cek saat aplikasi mulai sesudah ~45 detik, lalu tiap
 *   15 menit pada menit :07/:22/:37/:52 WIB (geseran deterministik
 *   khas GezyTeach: offset 7 menit), plus sinkronisasi paksa sekali
 *   sehari 01.00 WIB. Bila versi pusat <= versi terakhir tersinkron
 *   dan bukan paksa harian, tidak sinkron.
 * - Coalesce: maks satu proses cek/sinkron otomatis berjalan;
 *   permintaan saat berjalan menandai perlu cek ulang sesudah
 *   selesai. Jeda minimum antar sinkronisasi otomatis 30 detik.
 * - Baris Gagal > 0 -> status 'sebagian', versi TIDAK dimajukan,
 *   dicoba lagi putaran berikutnya. Kegagalan tampil di halaman
 *   Sinkronisasi dan dilaporkan sync-status best effort.
 * - Timeout cek versi/laporan ~5 detik; gagal = catat + coba lagi
 *   putaran berikut, tanpa retry beruntun, tidak memblokir pengguna.
 */

export type AutoSyncTrigger =
  | "ketukan"
  | "berkala"
  | "harian"
  | "manual"
  | "mulai";

export type AutoSyncStatus = "berhasil" | "sebagian" | "gagal" | "menunggu";

/** Geseran menit deterministik GezyTeach: cek berkala :07/:22/:37/:52 WIB. */
export const AUTO_SYNC_MINUTE_OFFSET = 7;
export const AUTO_SYNC_PERIOD_MS = 15 * 60_000;
export const AUTO_SYNC_MIN_INTERVAL_MS = 30_000;
export const AUTO_SYNC_CHECK_TIMEOUT_MS = 5_000;
export const AUTO_SYNC_START_DELAY_MS = 45_000;

const WIB_OFFSET_MS = 7 * 60 * 60_000;

type DbLike = typeof db;
type FetchFn = typeof fetch;

export function autoSyncEnvDisabled(): boolean {
  return process.env.GEZYLOGIN_AUTO_SYNC === "0";
}

// ---------------------------------------------------------------------------
// Logika murni (diuji unit)
// ---------------------------------------------------------------------------

export type CentralVersion = { version: number; changedAt: string | null };

/** Normalisasi respons GET /api/directory/version; null bila tidak sah. */
export function parseCentralVersion(body: unknown): CentralVersion | null {
  if (!body || typeof body !== "object") return null;
  const row = body as Record<string, unknown>;
  const raw = row.version;
  const version =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && /^\d+$/.test(raw.trim())
        ? Number(raw.trim())
        : NaN;
  if (!Number.isInteger(version) || version < 0) return null;
  const changedAt =
    typeof row.changed_at === "string" && row.changed_at.trim()
      ? row.changed_at.trim()
      : null;
  return { version, changedAt };
}

export type AutoSyncDecision = "terapkan" | "menunggu" | "manual" | "mutakhir";

/**
 * Keputusan menerapkan atau tidak. Gerbang awal dan mode Manual
 * menang atas paksa harian: paksa hanya melewati perbandingan versi.
 */
export function decideAutoSync(input: {
  gatePassed: boolean;
  autoEnabled: boolean;
  centralVersion: number;
  lastSyncedVersion: number | null;
  force?: boolean;
}): AutoSyncDecision {
  if (!input.gatePassed) return "menunggu";
  if (!input.autoEnabled) return "manual";
  if (
    input.force ||
    input.lastSyncedVersion === null ||
    input.centralVersion > input.lastSyncedVersion
  ) {
    return "terapkan";
  }
  return "mutakhir";
}

/**
 * Jumlah Baris Gagal dari laporan sync yang ada. Sebagian kegagalan
 * per baris menaikkan hitungan `gagal` entitasnya (mis. email ganda),
 * sebagian lain hanya tercatat sebagai error (mis. profil guru/siswa
 * gagal diambil, daftar siswa satu kelas gagal). Ambil yang terbesar
 * supaya tidak ada kegagalan yang lolos dari status 'sebagian'.
 */
export function computeFailedRows(report: SyncReport): number {
  const fromCounts = Object.values(report.counts).reduce(
    (sum, c) => sum + (c?.gagal ?? 0),
    0,
  );
  return Math.max(fromCounts, report.errors.length);
}

export function statusFromReport(report: SyncReport): AutoSyncStatus {
  if (report.status === "gagal") return "gagal";
  return computeFailedRows(report) > 0 ? "sebagian" : "berhasil";
}

/** Sisa jeda minimum antar sinkronisasi otomatis (ms), 0 bila boleh jalan. */
export function autoSyncWaitMs(
  lastAutoSyncAt: number | null | undefined,
  now: number,
  minIntervalMs: number = AUTO_SYNC_MIN_INTERVAL_MS,
): number {
  if (!lastAutoSyncAt) return 0;
  return Math.max(0, lastAutoSyncAt + minIntervalMs - now);
}

/** Slot cek berkala berikutnya (menit :07/:22/:37/:52 WIB) sesudah `now`. */
export function nextPeriodicCheckAt(now: number): number {
  const wib = new Date(now + WIB_OFFSET_MS);
  const candidate = new Date(wib);
  candidate.setUTCSeconds(0, 0);
  candidate.setUTCMinutes(
    Math.floor(wib.getUTCMinutes() / 15) * 15 + AUTO_SYNC_MINUTE_OFFSET,
  );
  if (candidate.getTime() <= wib.getTime()) {
    candidate.setTime(candidate.getTime() + AUTO_SYNC_PERIOD_MS);
  }
  return candidate.getTime() - WIB_OFFSET_MS;
}

/** Sinkronisasi paksa harian berikutnya: 01.00 WIB sesudah `now`. */
export function nextDailySyncAt(now: number): number {
  const wib = new Date(now + WIB_OFFSET_MS);
  const candidate = new Date(wib);
  candidate.setUTCHours(1, 0, 0, 0);
  if (candidate.getTime() <= wib.getTime()) {
    candidate.setUTCDate(candidate.getUTCDate() + 1);
  }
  return candidate.getTime() - WIB_OFFSET_MS;
}

/**
 * Verifikasi tanda tangan ketukan webhook. Format tanda tangan
 * GezyLogin tidak terdokumentasi di repo klien ini, jadi yang
 * diimplementasikan adalah asumsi kontrak bersama: HMAC-SHA256 hex
 * atas body mentah dengan secret GEZYLOGIN_WEBHOOK_SECRET, header
 * X-Gezy-Signature (awalan "sha256=" diterima bila pusat memakainya).
 * Perbandingan waktu-tetap. Secret kosong = verifikasi tidak dipakai
 * (ketukan diterima sebagai sinyal saja; pemanggil yang memutuskan).
 */
export function verifyKnockSignature(
  rawBody: string,
  header: string | null | undefined,
  secret: string,
): boolean {
  if (!secret) return true;
  if (!header) return false;
  const given = header.trim().toLowerCase().replace(/^sha256=/, "");
  if (!/^[0-9a-f]{64}$/.test(given)) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  return timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

/**
 * Penggabung permintaan cek: maks satu proses berjalan; permintaan
 * yang datang saat berjalan digabung menjadi satu cek ulang sesudah
 * selesai (pemicu terakhir menang, paksa digabung dengan OR).
 */
export class CheckCoalescer {
  private running: Promise<void> | null = null;
  private pending: { trigger: AutoSyncTrigger; force: boolean } | null = null;

  constructor(
    private readonly runOnce: (
      trigger: AutoSyncTrigger,
      force: boolean,
    ) => Promise<void>,
  ) {}

  request(
    trigger: AutoSyncTrigger,
    force = false,
  ): { started: boolean; coalesced: boolean } {
    if (this.running) {
      this.pending = {
        trigger,
        force: force || (this.pending?.force ?? false),
      };
      return { started: false, coalesced: true };
    }
    this.running = (async () => {
      let current: { trigger: AutoSyncTrigger; force: boolean } | null = {
        trigger,
        force,
      };
      while (current) {
        const { trigger: t, force: f } = current;
        this.pending = null;
        try {
          await this.runOnce(t, f);
        } catch {
          // runOnce mencatat kegagalannya sendiri; jaring pengaman
          // supaya coalescer tidak pernah macet karena satu error.
        }
        current = this.pending;
      }
    })().finally(() => {
      this.running = null;
    });
    return { started: true, coalesced: false };
  }

  /** Untuk tes/pematian rapi: tunggu proses yang berjalan selesai. */
  async whenIdle(): Promise<void> {
    await this.running?.catch(() => undefined);
  }

  get isRunning(): boolean {
    return this.running !== null;
  }
}

// ---------------------------------------------------------------------------
// Keadaan tersimpan (directory_sync_state, migrasi 0014)
// ---------------------------------------------------------------------------

export type AutoSyncStateView = {
  autoEnabled: boolean;
  lastSyncedVersion: number | null;
  centralVersion: number | null;
  centralChangedAt: string | null;
  lastCheckedAt: number | null;
  lastSyncAt: number | null;
  lastStatus: AutoSyncStatus;
  failedRows: number;
  lastMessage: string | null;
  lastTrigger: string | null;
  initialManualSyncAt: number | null;
  waitingReportedVersion: number | null;
  /** Gerbang awal lolos (pernah ada sinkronisasi manual berhasil). */
  gatePassed: boolean;
  envDisabled: boolean;
  /** Perkiraan cek berikutnya (epoch ms); null bila penjadwal mati. */
  nextCheckAt: number | null;
  /** False bila tabel keadaan belum ada (migrasi 0014 belum dijalankan). */
  stateAvailable: boolean;
};

function defaultStateView(now: number): AutoSyncStateView {
  return {
    autoEnabled: true,
    lastSyncedVersion: null,
    centralVersion: null,
    centralChangedAt: null,
    lastCheckedAt: null,
    lastSyncAt: null,
    lastStatus: "menunggu",
    failedRows: 0,
    lastMessage: null,
    lastTrigger: null,
    initialManualSyncAt: null,
    waitingReportedVersion: null,
    gatePassed: false,
    envDisabled: autoSyncEnvDisabled(),
    nextCheckAt: autoSyncEnvDisabled()
      ? null
      : Math.min(nextPeriodicCheckAt(now), nextDailySyncAt(now)),
    stateAvailable: false,
  };
}

async function ensureStateRow(dbx: DbLike) {
  await dbx
    .insert(directorySyncState)
    .values({ id: 1 })
    .onConflictDoNothing();
  const [row] = await dbx
    .select()
    .from(directorySyncState)
    .where(eq(directorySyncState.id, 1))
    .limit(1);
  if (!row) throw new Error("Baris keadaan sinkronisasi tidak bisa dibuat");
  return row;
}

/**
 * Gerbang awal: pernah ada sinkronisasi manual berhasil? Riwayat
 * manual sebelum 1.4.0 dikenali dari sync_runs mode 'full' status
 * 'selesai' berpemicu pengguna (run otomatis berpemicu null).
 * Hasilnya dipersistkan ke initial_manual_sync_at supaya tidak
 * bergantung selamanya pada baris riwayat (mis. akun pemicu dihapus
 * -> triggered_by_user_id menjadi null).
 */
async function detectInitialManualSync(
  dbx: DbLike,
  row: Awaited<ReturnType<typeof ensureStateRow>>,
): Promise<number | null> {
  if (row.initialManualSyncAt) return row.initialManualSyncAt;
  const [manual] = await dbx
    .select()
    .from(syncRuns)
    .where(
      and(
        eq(syncRuns.mode, "full"),
        eq(syncRuns.status, "selesai"),
        isNotNull(syncRuns.triggeredByUserId),
      ),
    )
    .orderBy(asc(syncRuns.id))
    .limit(1);
  if (!manual) return null;
  const at = manual.finishedAt ?? manual.startedAt;
  await dbx
    .update(directorySyncState)
    .set({ initialManualSyncAt: at, updatedAt: Date.now() })
    .where(eq(directorySyncState.id, 1));
  return at;
}

/**
 * Keadaan untuk halaman Sinkronisasi + keputusan otomatis. Tidak
 * pernah melempar: migrasi belum jalan -> tampilan bawaan dengan
 * pesan jelas, bukan halaman 500.
 */
export async function getAutoSyncState(
  opts: { dbx?: DbLike; now?: number } = {},
): Promise<AutoSyncStateView> {
  const now = opts.now ?? Date.now();
  const dbx = opts.dbx ?? db;
  try {
    const row = await ensureStateRow(dbx);
    const initialManualSyncAt = await detectInitialManualSync(dbx, row);
    return {
      autoEnabled: row.autoEnabled,
      lastSyncedVersion: row.lastSyncedVersion,
      centralVersion: row.centralVersion,
      centralChangedAt: row.centralChangedAt,
      lastCheckedAt: row.lastCheckedAt,
      lastSyncAt: row.lastSyncAt,
      lastStatus: (["berhasil", "sebagian", "gagal", "menunggu"].includes(
        row.lastStatus,
      )
        ? row.lastStatus
        : "menunggu") as AutoSyncStatus,
      failedRows: row.failedRows,
      lastMessage: row.lastMessage,
      lastTrigger: row.lastTrigger,
      initialManualSyncAt,
      waitingReportedVersion: row.waitingReportedVersion,
      gatePassed: initialManualSyncAt !== null,
      envDisabled: autoSyncEnvDisabled(),
      nextCheckAt: autoSyncEnvDisabled()
        ? null
        : Math.min(nextPeriodicCheckAt(now), nextDailySyncAt(now)),
      stateAvailable: true,
    };
  } catch {
    return {
      ...defaultStateView(now),
      lastMessage:
        "Tabel keadaan sinkronisasi otomatis belum tersedia — jalankan migrasi (bun run db:migrate) lalu muat ulang halaman ini.",
    };
  }
}

/** Saklar Otomatis/Manual dari halaman admin. */
export async function setAutoSyncEnabled(
  enabled: boolean,
  opts: { dbx?: DbLike } = {},
): Promise<void> {
  const dbx = opts.dbx ?? db;
  await ensureStateRow(dbx);
  await dbx
    .update(directorySyncState)
    .set({ autoEnabled: enabled, updatedAt: Date.now() })
    .where(eq(directorySyncState.id, 1));
}

type StatePatch = Partial<{
  lastSyncedVersion: number | null;
  centralVersion: number | null;
  centralChangedAt: string | null;
  lastCheckedAt: number | null;
  lastSyncAt: number | null;
  lastStatus: AutoSyncStatus;
  failedRows: number;
  lastMessage: string | null;
  lastTrigger: string | null;
  initialManualSyncAt: number | null;
  waitingReportedVersion: number | null;
}>;

async function updateState(dbx: DbLike, patch: StatePatch): Promise<void> {
  await ensureStateRow(dbx);
  await dbx
    .update(directorySyncState)
    .set({ ...patch, updatedAt: Date.now() })
    .where(eq(directorySyncState.id, 1));
}

// ---------------------------------------------------------------------------
// Panggilan ke pusat: cek versi + laporan status (best effort)
// ---------------------------------------------------------------------------

function fastCfg(timeoutMs?: number) {
  const cfg = directoryConfig();
  return {
    ...cfg,
    fetchTimeoutMs: Math.min(
      cfg.fetchTimeoutMs,
      timeoutMs ?? AUTO_SYNC_CHECK_TIMEOUT_MS,
    ),
  };
}

/** GET /api/directory/version dengan kredensial klien sendiri. */
export async function fetchCentralVersion(
  opts: { fetchFn?: FetchFn; timeoutMs?: number } = {},
): Promise<CentralVersion> {
  const cfg = fastCfg(opts.timeoutMs);
  const fetchFn = opts.fetchFn ?? fetch;
  const token = await requestDirectoryToken(cfg, fetchFn);
  const body = await directoryGet(cfg, token, "/api/directory/version", fetchFn);
  const parsed = parseCentralVersion(body);
  if (!parsed) {
    throw new DirectorySyncError(
      "Respons versi Directory tidak dikenali (field version tidak ada/bukan angka).",
    );
  }
  return parsed;
}

/**
 * Versi pusat sebelum sinkronisasi manual dimulai, tanpa pernah
 * melempar dan tanpa menahan tombol manual: pemanggil memulai
 * promise ini, memulai sync, lalu menunggu hasilnya di onFinish.
 */
export function fetchCentralVersionBestEffort(
  opts: { fetchFn?: FetchFn } = {},
): Promise<number | null> {
  return fetchCentralVersion(opts)
    .then((v) => v.version)
    .catch(() => null);
}

/** POST /api/directory/sync-status. Best effort: true bila terkirim. */
export async function reportSyncStatus(input: {
  version: number;
  status: AutoSyncStatus;
  failedRows: number;
  message: string;
  durationMs: number;
  trigger: AutoSyncTrigger;
  fetchFn?: FetchFn;
}): Promise<boolean> {
  try {
    const cfg = fastCfg();
    const fetchFn = input.fetchFn ?? fetch;
    const token = await requestDirectoryToken(cfg, fetchFn);
    const res = await fetchFn(`${cfg.baseUrl}/api/directory/sync-status`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        version: input.version,
        status: input.status,
        failed_rows: input.failedRows,
        message: input.message.slice(0, 500),
        duration_ms: Math.max(0, Math.round(input.durationMs)),
        trigger: input.trigger,
      }),
      signal: AbortSignal.timeout(cfg.fetchTimeoutMs),
    });
    return res.ok;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Satu putaran cek (+ terapkan bila perlu)
// ---------------------------------------------------------------------------

export type AutoSyncCheckOpts = {
  force?: boolean;
  fetchFn?: FetchFn;
  dbx?: DbLike;
  nowFn?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
  minIntervalMs?: number;
};

export type AutoSyncCheckResult = {
  outcome:
    | "berhasil"
    | "sebagian"
    | "gagal"
    | "menunggu"
    | "manual"
    | "mutakhir"
    | "gagal-cek"
    | "sudah-berjalan";
  centralVersion: number | null;
  message: string;
};

const TRIGGER_LABELS: Record<AutoSyncTrigger, string> = {
  ketukan: "ketukan",
  berkala: "berkala",
  harian: "harian",
  manual: "manual",
  mulai: "mulai",
};

/**
 * Satu putaran: cek versi, putuskan, terapkan lewat jalur sync yang
 * ada bila perlu, catat keadaan, laporkan ke pusat. Tidak melempar
 * untuk kegagalan pusat/DB keadaan — semuanya tercatat sebagai
 * status + pesan supaya tampil di halaman Sinkronisasi.
 */
export async function performAutoSyncCheck(
  trigger: AutoSyncTrigger,
  opts: AutoSyncCheckOpts = {},
): Promise<AutoSyncCheckResult> {
  const dbx = opts.dbx ?? db;
  const fetchFn = opts.fetchFn ?? fetch;
  const nowFn = opts.nowFn ?? Date.now;
  const sleepFn = opts.sleepFn ?? ((ms: number) => Bun.sleep(ms));
  const minIntervalMs = opts.minIntervalMs ?? AUTO_SYNC_MIN_INTERVAL_MS;
  const checkStartedAt = nowFn();
  let waitedForInterval = false;
  let waitedForRunning = 0;

  for (;;) {
    const state = await getAutoSyncState({ dbx, now: nowFn() });
    if (!state.stateAvailable) {
      return {
        outcome: "gagal-cek",
        centralVersion: null,
        message: state.lastMessage ?? "Keadaan sinkronisasi belum tersedia.",
      };
    }

    let central: CentralVersion;
    try {
      central = await fetchCentralVersion({ fetchFn });
    } catch (e) {
      const message = `Cek versi pusat gagal (${TRIGGER_LABELS[trigger]}): ${
        e instanceof Error ? e.message : "kesalahan tidak dikenal"
      } Dicoba lagi putaran berikutnya.`;
      await updateState(dbx, {
        lastCheckedAt: nowFn(),
        lastStatus: "gagal",
        lastMessage: message,
        lastTrigger: trigger,
      }).catch(() => undefined);
      await reportSyncStatus({
        version: state.centralVersion ?? state.lastSyncedVersion ?? 0,
        status: "gagal",
        failedRows: state.failedRows,
        message,
        durationMs: nowFn() - checkStartedAt,
        trigger,
        fetchFn,
      });
      return { outcome: "gagal-cek", centralVersion: null, message };
    }

    const checkedAt = nowFn();
    await updateState(dbx, {
      centralVersion: central.version,
      centralChangedAt: central.changedAt,
      lastCheckedAt: checkedAt,
      lastTrigger: trigger,
    }).catch(() => undefined);

    const decision = decideAutoSync({
      gatePassed: state.gatePassed,
      autoEnabled: state.autoEnabled,
      centralVersion: central.version,
      lastSyncedVersion: state.lastSyncedVersion,
      force: opts.force,
    });

    if (decision === "menunggu") {
      const message =
        "Menunggu sinkronisasi awal manual: jalankan Sinkronisasi sekarang sekali dari halaman ini, sesudah itu otomatis aktif.";
      await updateState(dbx, {
        lastStatus: "menunggu",
        lastMessage: message,
        lastTrigger: trigger,
      }).catch(() => undefined);
      // Laporkan 'menunggu' sekali per versi pusat, jangan spam.
      if (state.waitingReportedVersion !== central.version) {
        const sent = await reportSyncStatus({
          version: central.version,
          status: "menunggu",
          failedRows: 0,
          message,
          durationMs: nowFn() - checkStartedAt,
          trigger,
          fetchFn,
        });
        if (sent) {
          await updateState(dbx, {
            waitingReportedVersion: central.version,
          }).catch(() => undefined);
        }
      }
      return { outcome: "menunggu", centralVersion: central.version, message };
    }

    if (decision === "manual") {
      const newer =
        state.lastSyncedVersion === null ||
        central.version > state.lastSyncedVersion;
      const message = newer
        ? `Mode Manual: versi pusat ${central.version} tersedia (terakhir tersinkron ${state.lastSyncedVersion ?? "belum ada"}). Terapkan lewat tombol Sinkronisasi sekarang.`
        : `Mode Manual: sudah mutakhir di versi ${central.version}.`;
      await updateState(dbx, {
        lastMessage: message,
        lastTrigger: trigger,
      }).catch(() => undefined);
      return { outcome: "manual", centralVersion: central.version, message };
    }

    if (decision === "mutakhir") {
      const message = `Sudah mutakhir di versi pusat ${central.version}; tidak ada yang diterapkan.`;
      await updateState(dbx, {
        lastStatus: "berhasil",
        failedRows: 0,
        lastMessage: message,
        lastTrigger: trigger,
      }).catch(() => undefined);
      return { outcome: "mutakhir", centralVersion: central.version, message };
    }

    // decision === "terapkan": hormati jeda minimum antar sinkronisasi
    // otomatis (sinkronisasi manual terakhir tidak ikut dihitung).
    const lastAutoSyncAt =
      state.lastTrigger && state.lastTrigger !== "manual"
        ? state.lastSyncAt
        : null;
    const waitMs = autoSyncWaitMs(lastAutoSyncAt, nowFn(), minIntervalMs);
    if (waitMs > 0 && !waitedForInterval) {
      waitedForInterval = true;
      await sleepFn(waitMs);
      continue; // cek versi ulang sesudah jeda
    }

    const syncStartedAt = nowFn();
    let resolveReport!: (report: SyncReport | null) => void;
    const reportPromise = new Promise<SyncReport | null>((resolve) => {
      resolveReport = resolve;
    });
    let started: Awaited<ReturnType<typeof startDirectorySync>>;
    try {
      started = await startDirectorySync({
        triggeredBy: { id: null, name: `Otomatis (${TRIGGER_LABELS[trigger]})` },
        fetchFn,
        dbx,
        onFinish: (report) => resolveReport(report),
      });
    } catch (e) {
      const message = `Sinkronisasi otomatis (${TRIGGER_LABELS[trigger]}) gagal dimulai: ${
        e instanceof Error ? e.message : "kesalahan tidak dikenal"
      } Dicoba lagi putaran berikutnya.`;
      await updateState(dbx, {
        lastSyncAt: nowFn(),
        lastStatus: "gagal",
        lastMessage: message,
        lastTrigger: trigger,
      }).catch(() => undefined);
      await reportSyncStatus({
        version: central.version,
        status: "gagal",
        failedRows: state.failedRows,
        message,
        durationMs: nowFn() - syncStartedAt,
        trigger,
        fetchFn,
      });
      return { outcome: "gagal", centralVersion: central.version, message };
    }
    if (!started.started) {
      // Sinkronisasi lain (mis. manual) sedang berjalan: tunggu, lalu
      // cek ulang — versi mungkin sudah diterapkan oleh yang berjalan.
      waitedForRunning += 1;
      if (waitedForRunning > 3) {
        const message =
          "Sinkronisasi lain masih berjalan; cek otomatis ditunda ke putaran berikutnya.";
        await updateState(dbx, {
          lastMessage: message,
          lastTrigger: trigger,
        }).catch(() => undefined);
        return {
          outcome: "sudah-berjalan",
          centralVersion: central.version,
          message,
        };
      }
      const done = await whenBackgroundSyncDone();
      if (!done) await sleepFn(5_000);
      continue;
    }

    const report =
      (await Promise.race([
        reportPromise,
        whenBackgroundSyncDone().then((r) => r),
      ])) ??
      ({
        mode: "full",
        status: "gagal",
        counts: {},
        errors: [
          {
            entitas: "sync",
            kunci: "-",
            pesan: "Sinkronisasi otomatis berhenti tanpa laporan.",
          },
        ],
        lastEventId: 0,
        runId: started.runId,
      } satisfies SyncReport);
    const finishedAt = nowFn();
    const failedRows = computeFailedRows(report);
    const status = statusFromReport(report);
    const firstError = report.errors[0]?.pesan;
    const message =
      status === "berhasil"
        ? `Sinkronisasi otomatis (${TRIGGER_LABELS[trigger]}) berhasil ke versi pusat ${central.version}.`
        : status === "sebagian"
          ? `Sinkronisasi otomatis (${TRIGGER_LABELS[trigger]}) sebagian: ${failedRows} Baris Gagal, versi tidak dimajukan dan dicoba lagi putaran berikutnya.${firstError ? ` ${firstError}` : ""}`
          : `Sinkronisasi otomatis (${TRIGGER_LABELS[trigger]}) gagal.${firstError ? ` ${firstError}` : ""}`;

    await updateState(dbx, {
      // Versi hanya dimajukan bila bersih tanpa Baris Gagal.
      lastSyncedVersion:
        status === "berhasil" ? central.version : state.lastSyncedVersion,
      lastSyncAt: finishedAt,
      lastStatus: status,
      failedRows,
      lastMessage: message,
      lastTrigger: trigger,
      waitingReportedVersion: null,
    }).catch(() => undefined);

    await reportSyncStatus({
      version: central.version,
      status,
      failedRows,
      message,
      durationMs: finishedAt - syncStartedAt,
      trigger,
      fetchFn,
    });
    if (!opts.dbx) {
      await logActivity({
        userId: null,
        userName: "Sistem (sinkronisasi otomatis)",
        userRole: null,
        action: "sync_directory",
        detail: message,
      });
    }
    return { outcome: status, centralVersion: central.version, message };
  }
}

// ---------------------------------------------------------------------------
// Sinkronisasi manual selesai: gerbang awal + versi + laporan pusat
// ---------------------------------------------------------------------------

/**
 * Catat hasil sinkronisasi MANUAL penuh (dipanggil onFinish tombol/API
 * manual). Sinkronisasi manual yang selesai membuka gerbang awal;
 * versi hanya dimajukan bila tanpa Baris Gagal; hasil dilaporkan ke
 * pusat dengan trigger 'manual' best effort. Simulasi (dry-run) tidak
 * dicatat di sini. Tidak pernah melempar.
 */
export async function noteManualSyncFinished(
  report: SyncReport,
  opts: {
    versionBefore?: number | null;
    durationMs?: number;
    fetchFn?: FetchFn;
    dbx?: DbLike;
    nowFn?: () => number;
  } = {},
): Promise<{ status: AutoSyncStatus; failedRows: number; version: number | null }> {
  const dbx = opts.dbx ?? db;
  const fetchFn = opts.fetchFn ?? fetch;
  const now = (opts.nowFn ?? Date.now)();
  const failedRows = computeFailedRows(report);
  const status = statusFromReport(report);
  let version = opts.versionBefore ?? null;
  if (version === null) {
    version = await fetchCentralVersionBestEffort({ fetchFn });
  }
  const firstError = report.errors[0]?.pesan;
  const message =
    status === "berhasil"
      ? `Sinkronisasi manual berhasil${version !== null ? ` ke versi pusat ${version}` : ""}. Sinkronisasi otomatis kini aktif.`
      : status === "sebagian"
        ? `Sinkronisasi manual sebagian: ${failedRows} Baris Gagal, versi tidak dimajukan.${firstError ? ` ${firstError}` : ""}`
        : `Sinkronisasi manual gagal.${firstError ? ` ${firstError}` : ""}`;
  try {
    const state = await getAutoSyncState({ dbx, now });
    await updateState(dbx, {
      // Gerbang awal hanya dibuka sinkronisasi manual yang selesai
      // (termasuk sebagian: admin sudah melihat hasilnya; otomatis
      // akan mencoba lagi Baris Gagalnya).
      initialManualSyncAt:
        state.initialManualSyncAt ??
        (report.status === "selesai" ? now : null),
      lastSyncedVersion:
        status === "berhasil" && version !== null
          ? version
          : state.lastSyncedVersion,
      centralVersion: version ?? state.centralVersion,
      lastSyncAt: now,
      lastStatus: status,
      failedRows,
      lastMessage: message,
      lastTrigger: "manual",
      waitingReportedVersion: null,
    });
  } catch {
    // Keadaan tidak bisa dicatat (mis. migrasi belum jalan): sinkronisasi
    // manualnya sendiri sudah selesai, jangan ganggu pemanggil.
  }
  if (version !== null) {
    await reportSyncStatus({
      version,
      status,
      failedRows,
      message,
      durationMs: opts.durationMs ?? 0,
      trigger: "manual",
      fetchFn,
    });
  }
  return { status, failedRows, version };
}

// ---------------------------------------------------------------------------
// Coalescer tunggal + penjadwal
// ---------------------------------------------------------------------------

const coalescer = new CheckCoalescer(async (trigger, force) => {
  await performAutoSyncCheck(trigger, { force });
});

/**
 * Minta cek otomatis (ketukan/penjadwal). Respons pemanggil tidak
 * menunggu: kerja berjalan di latar belakang, permintaan yang datang
 * saat proses berjalan digabung jadi satu cek ulang.
 */
export function requestAutoSyncCheck(
  trigger: AutoSyncTrigger,
  force = false,
): { accepted: boolean; started: boolean; coalesced: boolean } {
  if (autoSyncEnvDisabled()) {
    return { accepted: false, started: false, coalesced: false };
  }
  const result = coalescer.request(trigger, force);
  return { accepted: true, ...result };
}

/** Untuk tes: tunggu cek otomatis yang berjalan selesai. */
export async function whenAutoSyncIdle(): Promise<void> {
  await coalescer.whenIdle();
}

let schedulerTimers: ReturnType<typeof setTimeout>[] = [];
let schedulerStarted = false;

function armTimer(delayMs: number, fn: () => void): void {
  const timer = setTimeout(fn, Math.max(1_000, delayMs));
  // Penjadwal tidak boleh menahan proses tetap hidup sendirian.
  (timer as { unref?: () => void }).unref?.();
  schedulerTimers.push(timer);
}

/**
 * Mulai penjadwal sinkronisasi otomatis. Dipanggil sekali dari
 * src/index.ts. Mati bila GEZYLOGIN_AUTO_SYNC=0 atau di lingkungan
 * tes (NODE_ENV=test) supaya tes tidak memukul pusat sungguhan.
 */
export function startAutoSyncScheduler(
  opts: { startDelayMs?: number } = {},
): boolean {
  if (schedulerStarted) return false;
  if (autoSyncEnvDisabled()) return false;
  if (process.env.NODE_ENV === "test") return false;
  schedulerStarted = true;

  armTimer(opts.startDelayMs ?? AUTO_SYNC_START_DELAY_MS, () => {
    requestAutoSyncCheck("mulai");
  });

  const armPeriodic = () => {
    armTimer(nextPeriodicCheckAt(Date.now()) - Date.now(), () => {
      requestAutoSyncCheck("berkala");
      armPeriodic();
    });
  };
  armPeriodic();

  const armDaily = () => {
    armTimer(nextDailySyncAt(Date.now()) - Date.now(), () => {
      requestAutoSyncCheck("harian", true);
      armDaily();
    });
  };
  armDaily();
  return true;
}

export function stopAutoSyncScheduler(): void {
  for (const timer of schedulerTimers) clearTimeout(timer);
  schedulerTimers = [];
  schedulerStarted = false;
}
