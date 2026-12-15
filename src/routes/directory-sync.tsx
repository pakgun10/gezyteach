import { Hono } from "hono";
import { AdminHeader } from "../components/AdminHeader";
import { Alert } from "../components/Alert";
import { Layout } from "../components/Layout";
import type { SessionUser } from "../services/auth.service";
import { logActivity } from "../services/activity-log.service";
import {
  fetchCentralVersionBestEffort,
  getAutoSyncState,
  noteManualSyncFinished,
  setAutoSyncEnabled,
  type AutoSyncStateView,
} from "../services/directory-auto-sync.service";
import {
  directoryConfig,
  failStaleRuns,
  getRunningRun,
  listSyncRuns,
  runDirectorySync,
  startDirectorySync,
  type EntityCounts,
  type SyncCounts,
} from "../services/directory-sync.service";

type AppContext = {
  Variables: { user: SessionUser };
};

export const directorySyncRoutes = new Hono<AppContext>();

function formatCounts(counts: SyncCounts): string {
  return Object.entries(counts)
    .map(
      ([entitas, c]) =>
        `${entitas}: +${c.dibuat} dibuat, ~${c.diperbarui} diperbarui, ${c.dilewati} dilewati, ${c.gagal} gagal`,
    )
    .join(" | ");
}

/** Label ramah + urutan tetap untuk baris laporan (bukan urutan acak objek). */
const ENTITY_LABELS: Record<string, string> = {
  periode: "Periode",
  mapel: "Mapel",
  kelas: "Kelas",
  pengguna: "Pengguna (guru)",
  siswa: "Siswa",
  penugasan: "Penugasan guru",
};
const ENTITY_ORDER = ["periode", "mapel", "kelas", "pengguna", "siswa", "penugasan"];

/**
 * Laporan hitungan sebagai tabel — jauh lebih mudah dibaca daripada
 * satu baris panjang "periode: +0 dibuat, ~1 diperbarui, ... | mapel: ...".
 * Dipakai untuk banner hasil sync (laporan terbaru) dan kolom Hasil di
 * riwayat. Baris "Total" menjumlahkan tiap kolom; sel Gagal berwarna
 * merah bila ada yang gagal.
 */
function CountsTable({ counts, compact = false }: { counts: SyncCounts; compact?: boolean }) {
  type CountRow = { label: string; dibuat: number; diperbarui: number; dilewati: number; gagal: number };
  const rows: CountRow[] = [
    ...ENTITY_ORDER.filter((k) => counts[k]).map((k) => ({
      label: ENTITY_LABELS[k] ?? k,
      ...(counts[k] as EntityCounts),
    })),
    ...Object.entries(counts)
      .filter(([k]) => !ENTITY_ORDER.includes(k))
      .map(([k, c]) => ({ label: k, ...c })),
  ];
  const total = rows.reduce(
    (t, r) => ({
      dibuat: t.dibuat + r.dibuat,
      diperbarui: t.diperbarui + r.diperbarui,
      dilewati: t.dilewati + r.dilewati,
      gagal: t.gagal + r.gagal,
    }),
    { dibuat: 0, diperbarui: 0, dilewati: 0, gagal: 0 },
  );
  const cell = compact ? "py-1 pr-2" : "py-2 pr-3";
  return (
    <table class={`w-full ${compact ? "text-xs" : "text-sm"}`}>
      <thead>
        <tr class="text-left text-slate-500">
          <th class={cell}>Data</th>
          <th class={cell}>Dibuat</th>
          <th class={cell}>Diperbarui</th>
          <th class={cell}>Dilewati</th>
          <th class={cell}>Gagal</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr class="border-t border-slate-200 dark:border-white/10 align-top">
            <td class={cell}>{r.label}</td>
            <td class={cell}>{r.dibuat}</td>
            <td class={cell}>{r.diperbarui}</td>
            <td class={cell}>{r.dilewati}</td>
            <td class={`${cell} ${r.gagal > 0 ? "text-red-600 dark:text-red-400 font-semibold" : ""}`}>
              {r.gagal}
            </td>
          </tr>
        ))}
        <tr class="border-t border-slate-200 dark:border-white/10 font-semibold">
          <td class={cell}>Total</td>
          <td class={cell}>{total.dibuat}</td>
          <td class={cell}>{total.diperbarui}</td>
          <td class={cell}>{total.dilewati}</td>
          <td class={`${cell} ${total.gagal > 0 ? "text-red-600 dark:text-red-400" : ""}`}>
            {total.gagal}
          </td>
        </tr>
      </tbody>
    </table>
  );
}

function formatTime(ms: number | null | undefined): string {
  if (!ms) return "-";
  return new Date(ms).toLocaleString("id-ID", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Waktu kartu sinkronisasi otomatis selalu WIB, apa pun zona server. */
function formatTimeWib(ms: number | null | undefined): string {
  if (!ms) return "-";
  return `${new Date(ms).toLocaleString("id-ID", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Asia/Jakarta",
  })} WIB`;
}

const AUTO_STATUS_LABELS: Record<string, string> = {
  berhasil: "Berhasil",
  sebagian: "Sebagian (ada Baris Gagal)",
  gagal: "Gagal",
  menunggu: "Menunggu sinkronisasi awal manual",
};

const TRIGGER_LABELS: Record<string, string> = {
  ketukan: "ketukan GezyLogin",
  berkala: "berkala 15 menit",
  harian: "paksa harian 01.00 WIB",
  manual: "manual",
  mulai: "aplikasi mulai",
};

/**
 * Kartu sinkronisasi otomatis (1.4.0): mode + saklar Otomatis/Manual,
 * versi terakhir tersinkron vs versi pusat yang diketahui, cek/sinkron
 * terakhir, status + Baris Gagal, dan perkiraan cek berikutnya.
 * Warna mengikuti pola kartu lain (terbaca gelap/terang).
 */
function AutoSyncCard({ state }: { state: AutoSyncStateView }) {
  const modeLabel = state.envDisabled
    ? "Mati (GEZYLOGIN_AUTO_SYNC=0)"
    : state.autoEnabled
      ? "Otomatis"
      : "Manual";
  const rows: [string, string][] = [
    ["Mode", modeLabel],
    [
      "Gerbang awal",
      state.gatePassed
        ? `lolos (sinkronisasi manual berhasil ${formatTimeWib(state.initialManualSyncAt)})`
        : "belum lolos — jalankan Sinkronisasi sekarang sekali",
    ],
    [
      "Versi terakhir tersinkron",
      state.lastSyncedVersion !== null ? String(state.lastSyncedVersion) : "belum ada",
    ],
    [
      "Versi pusat terakhir diketahui",
      state.centralVersion !== null
        ? `${state.centralVersion}${state.centralChangedAt ? ` (berubah ${state.centralChangedAt})` : ""}`
        : "belum pernah dicek",
    ],
    ["Cek versi terakhir", formatTimeWib(state.lastCheckedAt)],
    [
      "Sinkronisasi terakhir",
      `${formatTimeWib(state.lastSyncAt)}${state.lastTrigger ? ` — pemicu ${TRIGGER_LABELS[state.lastTrigger] ?? state.lastTrigger}` : ""}`,
    ],
    [
      "Status terakhir",
      `${AUTO_STATUS_LABELS[state.lastStatus] ?? state.lastStatus} · Baris Gagal: ${state.failedRows}`,
    ],
    [
      "Perkiraan cek berikutnya",
      state.envDisabled
        ? "penjadwal mati"
        : `${formatTimeWib(state.nextCheckAt)} (berkala tiap 15 menit menit :07/:22/:37/:52 WIB + paksa harian 01.00 WIB)`,
    ],
  ];
  return (
    <div class="gt-card p-5 mb-4">
      <h2 class="text-lg font-semibold mb-2">Sinkronisasi otomatis</h2>
      <p class="text-sm text-slate-600 dark:text-slate-300">
        GezyLogin mengetuk aplikasi ini setiap data master berubah, dan
        aplikasi juga mengecek versi pusat berkala. Data hanya ditarik
        bila versi pusat lebih baru; yang hilang dari pusat tidak
        dihapus. Otomatis baru menerapkan sesudah pernah ada
        sinkronisasi manual berhasil.
      </p>
      <dl class="mt-3 text-sm">
        {rows.map(([label, value]) => (
          <div class="flex flex-wrap gap-x-2 py-1 border-t border-slate-200 dark:border-white/10">
            <dt class="font-medium min-w-52">{label}</dt>
            <dd class={label === "Status terakhir" && state.failedRows > 0 ? "text-red-600 dark:text-red-400 font-semibold" : ""}>
              {value}
            </dd>
          </div>
        ))}
      </dl>
      {state.lastMessage && (
        <p class="text-sm mt-2 text-slate-600 dark:text-slate-300">
          {state.lastMessage}
        </p>
      )}
      <form
        method="post"
        action="/app/admin/sync/auto-mode"
        class="mt-3 flex flex-wrap items-center gap-3"
      >
        <span class="text-sm font-medium">Saklar:</span>
        <button
          type="submit"
          name="mode"
          value="otomatis"
          class={state.autoEnabled && !state.envDisabled ? "gt-btn-primary px-4 py-2 text-sm" : "px-4 py-2 text-sm rounded-lg border border-slate-300 dark:border-white/20"}
          disabled={state.envDisabled}
        >
          Otomatis{state.autoEnabled ? " (aktif)" : ""}
        </button>
        <button
          type="submit"
          name="mode"
          value="manual"
          class={!state.autoEnabled ? "gt-btn-primary px-4 py-2 text-sm" : "px-4 py-2 text-sm rounded-lg border border-slate-300 dark:border-white/20"}
          disabled={state.envDisabled}
        >
          Manual{!state.autoEnabled ? " (aktif)" : ""}
        </button>
        {state.envDisabled && (
          <span class="text-sm text-slate-500">
            Saklar dikunci env GEZYLOGIN_AUTO_SYNC=0 di server.
          </span>
        )}
      </form>
      {!state.autoEnabled && !state.envDisabled && (
        <p class="text-sm mt-2 text-slate-500">
          Mode Manual: penjadwal dan ketukan tidak menerapkan apa pun;
          cek versi tetap mencatat versi yang tersedia di atas.
        </p>
      )}
    </div>
  );
}

function SyncPage({
  currentUser,
  runs,
  secretConfigured,
  running,
  autoState,
  error,
  success,
  report,
}: {
  currentUser: SessionUser;
  runs: Awaited<ReturnType<typeof listSyncRuns>>;
  secretConfigured: boolean;
  running: boolean;
  autoState: AutoSyncStateView;
  error?: string;
  success?: string;
  report?: SyncCounts | null;
}) {
  const last = runs[0];
  return (
    <Layout title="Sinkronisasi Data" user={currentUser} activeNav="admin-sync">
      <AdminHeader
        title="Sinkronisasi"
        subtitle="Data master dari Directory GezyLogin, satu arah dan pusat yang menang."
      />

      {success && report ? (
        <div class="gt-card p-5 mb-4">
          <h2 class="text-lg font-semibold mb-3">{success}</h2>
          <div class="overflow-x-auto">
            <CountsTable counts={report} />
          </div>
        </div>
      ) : (
        success && <Alert variant="success">{success}</Alert>
      )}
      {error && <Alert variant="error">{error}</Alert>}

      <div class="gt-card p-5 mb-4">
        <h2 class="text-lg font-semibold mb-2">Data master dari GezyLogin</h2>
        <p class="text-sm text-slate-600 dark:text-slate-300">
          Menarik pengguna (guru), periode, mapel, kelas, siswa, dan
          penugasan guru dari Directory GezyLogin. Satu arah, pusat yang
          menang — hanya untuk data master. Jurnal, nilai, absensi, PIN
          siswa, dan kata sandi <strong>tidak pernah</strong> disentuh
          sinkronisasi.
        </p>
        <p class="text-sm mt-2">
          Kredensial Directory:{" "}
          {secretConfigured ? (
            <strong>terkonfigurasi</strong>
          ) : (
            <strong>
              belum dikonfigurasi — isi GEZYLOGIN_CLIENT_SECRET di env Teach
            </strong>
          )}
        </p>
        {last && (
          <p class="text-sm mt-1">
            Sync terakhir: {formatTime(last.finishedAt ?? last.startedAt)} —{" "}
            {last.status} ({last.mode === "dry_run" ? "simulasi" : "penuh"})
          </p>
        )}
        {running && (
          <div class="mt-3">
            <Alert variant="success">
              Sinkronisasi sedang berjalan di latar belakang. Halaman ini
              dimuat ulang otomatis; hasil akhirnya muncul di riwayat di
              bawah. Tombol dikunci sampai sync selesai supaya tidak dobel.
            </Alert>
            <script
              dangerouslySetInnerHTML={{
                __html: "setTimeout(function(){location.reload();},10000);",
              }}
            />
          </div>
        )}
        <form method="post" action="/app/admin/sync" class="mt-3 flex flex-wrap items-center gap-3">
          <label class="flex items-center gap-2 text-sm">
            <input type="checkbox" name="dry_run" value="1" />
            Simulasi saja (dry-run, tidak menulis apa pun)
          </label>
          <button
            type="submit"
            class="gt-btn-primary px-4 py-2 text-sm"
            disabled={!secretConfigured || running}
          >
            {running ? "Sinkronisasi berjalan…" : "Sinkronisasi sekarang"}
          </button>
        </form>
        {!secretConfigured && (
          <p class="text-sm mt-2 text-slate-500">
            Tombol di atas aktif setelah secret dibuat di Panel Admin
            GezyLogin (Klien Aplikasi → GezyTeach → rotasi client_secret)
            dan disimpan di env VPS Teach. Lihat
            docs/sinkronisasi-directory.md.
          </p>
        )}
      </div>

      <AutoSyncCard state={autoState} />

      <div class="gt-card p-5">
        <h2 class="text-lg font-semibold mb-3">Riwayat sinkronisasi</h2>
        {runs.length === 0 ? (
          <p class="text-sm text-slate-500">Belum pernah sinkronisasi.</p>
        ) : (
          <div class="overflow-x-auto">
            <table class="w-full text-sm">
              <thead>
                <tr class="text-left text-slate-500">
                  <th class="py-2 pr-3">Waktu</th>
                  <th class="py-2 pr-3">Pemicu</th>
                  <th class="py-2 pr-3">Mode</th>
                  <th class="py-2 pr-3">Status</th>
                  <th class="py-2 pr-3">Hasil</th>
                </tr>
              </thead>
              <tbody>
                {runs.map((r) => (
                  <tr class="border-t border-slate-200 dark:border-white/10 align-top">
                    <td class="py-2 pr-3 whitespace-nowrap">
                      {formatTime(r.finishedAt ?? r.startedAt)}
                    </td>
                    <td class="py-2 pr-3">{r.triggeredByName}</td>
                    <td class="py-2 pr-3">
                      {r.mode === "dry_run" ? "simulasi" : "penuh"}
                    </td>
                    <td class="py-2 pr-3">{r.status}</td>
                    <td class="py-2 pr-3">
                      <div class="overflow-x-auto">
                        <CountsTable counts={r.counts} compact />
                      </div>
                      {r.errors.length > 0 && (
                        <ul class="mt-1 list-disc pl-4 text-red-600 dark:text-red-400">
                          {r.errors.slice(0, 5).map((e) => (
                            <li>
                              [{e.entitas}] {e.kunci}: {e.pesan}
                            </li>
                          ))}
                          {r.errors.length > 5 && (
                            <li>…dan {r.errors.length - 5} error lainnya.</li>
                          )}
                        </ul>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </Layout>
  );
}

directorySyncRoutes.get("/app/admin/sync", async (c) => {
  const user = c.get("user");
  // Run yang macet (proses restart di tengah sync) ditandai gagal di
  // sini supaya status + tombol di halaman tidak menggantung selamanya.
  await failStaleRuns();
  const runs = await listSyncRuns(20);
  const running = (await getRunningRun()) !== null;
  const autoState = await getAutoSyncState();
  const secretConfigured = Boolean(directoryConfig().clientSecret);
  // Laporan hitungan dibawa lewat param `report` (JSON) supaya halaman
  // bisa menampilkannya sebagai tabel, bukan satu baris panjang.
  let report: SyncCounts | null = null;
  const rawReport = c.req.query("report");
  if (rawReport) {
    try {
      report = JSON.parse(rawReport) as SyncCounts;
    } catch {
      report = null;
    }
  }
  return c.html(
    <SyncPage
      currentUser={user}
      runs={runs}
      secretConfigured={secretConfigured}
      running={running}
      autoState={autoState}
      error={c.req.query("error") ?? undefined}
      success={c.req.query("success") ?? undefined}
      report={report}
    />,
  );
});

directorySyncRoutes.post("/app/admin/sync", async (c) => {
  const user = c.get("user");
  const body = await c.req.parseBody().catch(() => ({} as any));
  const dryRun = body?.dry_run === "1" || body?.dry_run === "on";
  if (!dryRun) {
    // Sync penuh berjalan di latar belakang: halaman langsung kembali,
    // hasil akhir dilihat di riwayat. Dulu request ini menunggu sync
    // selesai dan koneksinya diputus di tengah (Cloudflare 502) padahal
    // sync-nya berhasil di server.
    // Versi pusat mulai diambil sebelum sync (tanpa menahan tombol)
    // supaya hasil manual bisa memajukan versi tersinkron + membuka
    // gerbang awal otomatis + dilaporkan ke pusat (trigger manual).
    const manualStartedAt = Date.now();
    const versionBeforePromise = fetchCentralVersionBestEffort();
    const result = await startDirectorySync({
      triggeredBy: { id: user.id, name: user.name },
      onFinish: async (report) => {
        await noteManualSyncFinished(report, {
          versionBefore: await versionBeforePromise,
          durationMs: Date.now() - manualStartedAt,
        });
        await logActivity({
          userId: user.id,
          userName: user.name,
          userRole: user.role,
          action: "sync_directory",
          detail: `Sinkronisasi Directory (penuh): ${report.status}. ${formatCounts(report.counts)}`,
        });
      },
    });
    if (!result.started) {
      return c.redirect(
        `/app/admin/sync?error=${encodeURIComponent(
          `Sinkronisasi sudah berjalan${result.startedAt ? ` sejak ${formatTime(result.startedAt)}` : ""}. Tunggu sampai selesai, hasilnya muncul di riwayat di bawah.`,
        )}`,
      );
    }
    await logActivity({
      userId: user.id,
      userName: user.name,
      userRole: user.role,
      action: "sync_directory",
      detail: "Sinkronisasi Directory (penuh) dimulai di latar belakang.",
    });
    return c.redirect(
      `/app/admin/sync?success=${encodeURIComponent(
        "Sinkronisasi dimulai dan berjalan di latar belakang. Halaman ini dimuat ulang otomatis; hasil akhirnya muncul di riwayat di bawah.",
      )}`,
    );
  }
  // Dry-run tetap sinkron: tidak menulis, tidak mencatat run, hasil
  // langsung tampil sebagai tabel seperti sebelumnya.
  const report = await runDirectorySync({
    dryRun,
    triggeredBy: { id: user.id, name: user.name },
  });
  await logActivity({
    userId: user.id,
    userName: user.name,
    userRole: user.role,
    action: "sync_directory",
    detail: `Sinkronisasi Directory (${dryRun ? "simulasi" : "penuh"}): ${report.status}. ${formatCounts(report.counts)}`,
  });
  if (report.status === "gagal") {
    const first = report.errors[0];
    return c.redirect(
      `/app/admin/sync?error=${encodeURIComponent(
        first?.pesan ?? "Sinkronisasi gagal.",
      )}`,
    );
  }
  return c.redirect(
    `/app/admin/sync?success=${encodeURIComponent(
      `Sinkronisasi ${dryRun ? "simulasi " : ""}selesai.`,
    )}&report=${encodeURIComponent(JSON.stringify(report.counts))}`,
  );
});

// Saklar Otomatis/Manual sinkronisasi otomatis (1.4.0). requireAdmin
// dipasang di src/index.ts untuk /app/admin/*.
directorySyncRoutes.post("/app/admin/sync/auto-mode", async (c) => {
  const user = c.get("user");
  const body = await c.req.parseBody().catch(() => ({} as any));
  const mode = body?.mode === "manual" ? "manual" : "otomatis";
  try {
    await setAutoSyncEnabled(mode === "otomatis");
  } catch {
    return c.redirect(
      `/app/admin/sync?error=${encodeURIComponent(
        "Saklar sinkronisasi otomatis tidak bisa disimpan — jalankan migrasi (bun run db:migrate) lalu coba lagi.",
      )}`,
    );
  }
  await logActivity({
    userId: user.id,
    userName: user.name,
    userRole: user.role,
    action: "sync_directory",
    detail: `Saklar sinkronisasi otomatis diubah ke mode ${mode === "otomatis" ? "Otomatis" : "Manual"}.`,
  });
  return c.redirect(
    `/app/admin/sync?success=${encodeURIComponent(
      mode === "otomatis"
        ? "Mode Otomatis aktif: ketukan GezyLogin dan cek berkala akan menerapkan data master bila versi pusat lebih baru (sesudah gerbang awal lolos)."
        : "Mode Manual aktif: penjadwal dan ketukan tidak menerapkan apa pun; gunakan tombol Sinkronisasi sekarang.",
    )}`,
  );
});

// ---------- API JSON (untuk pemicu server-ke-server, mis. Panel Admin
// GezyLogin di masa depan). requireAdmin dipasang di src/index.ts
// (app.use("/api/v1/admin/*", requireAdmin)) — endpoint ini tidak bisa
// dipanggil pengguna biasa maupun tanpa sesi.
//
// Sync penuh: dimulai di latar belakang, dibalas 202 { run_id, status:
// "berjalan" } — hasil akhir dibaca lewat GET /api/v1/admin/sync/runs.
// Bila sudah ada sync berjalan, run baru TIDAK dimulai; balasannya
// tetap 202 dengan run_id yang sedang berjalan + already_running: true.
// Dry-run (dry_run: true): tetap sinkron, dibalas 200 dengan laporan
// lengkap (tidak menulis, tidak mencatat run). ----------
directorySyncRoutes.post("/api/v1/admin/sync", async (c) => {
  const user = c.get("user");
  const body = await c.req.json().catch(() => ({} as any));
  const dryRun = body?.dry_run === true || body?.dry_run === 1;
  if (!dryRun) {
    const manualStartedAt = Date.now();
    const versionBeforePromise = fetchCentralVersionBestEffort();
    const result = await startDirectorySync({
      triggeredBy: { id: user.id, name: user.name },
      onFinish: async (report) => {
        await noteManualSyncFinished(report, {
          versionBefore: await versionBeforePromise,
          durationMs: Date.now() - manualStartedAt,
        });
        await logActivity({
          userId: user.id,
          userName: user.name,
          userRole: user.role,
          action: "sync_directory",
          detail: `Sinkronisasi Directory via API (penuh): ${report.status}. ${formatCounts(report.counts)}`,
        });
      },
    });
    await logActivity({
      userId: user.id,
      userName: user.name,
      userRole: user.role,
      action: "sync_directory",
      detail: result.started
        ? "Sinkronisasi Directory via API (penuh) dimulai di latar belakang."
        : "Sinkronisasi Directory via API diminta, tetapi sudah ada yang berjalan.",
    });
    return c.json(
      {
        ok: true,
        mode: "full",
        status: result.status,
        run_id: result.runId,
        already_running: !result.started,
      },
      202,
    );
  }
  const report = await runDirectorySync({
    dryRun,
    triggeredBy: { id: user.id, name: user.name },
  });
  await logActivity({
    userId: user.id,
    userName: user.name,
    userRole: user.role,
    action: "sync_directory",
    detail: `Sinkronisasi Directory via API (simulasi): ${report.status}. ${formatCounts(report.counts)}`,
  });
  return c.json(
    {
      ok: report.status === "selesai",
      mode: report.mode,
      status: report.status,
      counts: report.counts,
      errors: report.errors,
      run_id: report.runId,
    },
    report.status === "selesai" ? 200 : 500,
  );
});

directorySyncRoutes.get("/api/v1/admin/sync/runs", async (c) => {
  await failStaleRuns();
  const runs = await listSyncRuns(20);
  return c.json({ runs });
});
