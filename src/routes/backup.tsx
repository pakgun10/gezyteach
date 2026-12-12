import { Hono } from "hono";
import { deleteCookie } from "hono/cookie";
import { AdminHeader } from "../components/AdminHeader";
import { Alert } from "../components/Alert";
import { Layout } from "../components/Layout";
import { SESSION_COOKIE } from "../middleware/auth";
import type { SessionUser } from "../services/auth.service";
import {
  lastBackupAt,
  logActivity,
  logForUser,
} from "../services/activity-log.service";
import {
  BACKUP_TABLE_LABELS,
  backupFileName,
  backupTableCounts,
  createPendingRestore,
  exportBackupData,
  getBackupSummary,
  restoreBackupData,
  takePendingRestore,
  validateBackupData,
  type BackupData,
} from "../services/backup.service";
import { formatNumberId } from "../utils/admin-ui";

type AppContext = {
  Variables: { user: SessionUser };
};

export const backupRoutes = new Hono<AppContext>();

function formatBackupTime(ms: number): string {
  return new Date(ms).toLocaleString("id-ID", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

const ERROR_MESSAGES: Record<string, string> = {
  no_file: "Pilih dulu berkas backup (.json) yang akan dipulihkan.",
  invalid_file: "Berkas tidak bisa dibaca sebagai JSON.",
  invalid_backup: "Berkas bukan backup GezyTeach yang valid.",
  confirm_required: "Centang dulu pernyataan persetujuan sebelum restore.",
  restore_text_required:
    "Ketik RESTORE persis (huruf besar semua) untuk melanjutkan restore.",
  expired: "Konfirmasi restore sudah kedaluwarsa (lebih dari 10 menit) atau bukan dari akun Anda. Unggah ulang berkasnya.",
  restore_failed:
    "Restore gagal (kemungkinan isi berkas tidak cocok dengan skema). Data lama tidak berubah.",
};

function RestoreSteps({ active }: { active: 1 | 2 }) {
  const steps = ["1 Pilih berkas", "2 Ringkasan", "3 Konfirmasi"];
  return (
    <div class="flex flex-wrap gap-2">
      {steps.map((label, i) => (
        <span
          class={`rounded-full px-3 py-1 text-[13px] font-medium ${
            i + 1 === active || (active === 2 && i === 2)
              ? "bg-indigo-100 text-indigo-700 dark:bg-indigo-500/25 dark:text-indigo-200"
              : "bg-slate-200/70 text-slate-500 dark:bg-white/10 dark:text-slate-400"
          }`}
          aria-current={i + 1 === active ? "step" : undefined}
        >
          {label}
        </span>
      ))}
    </div>
  );
}

function BackupPage({
  user,
  summary,
  lastBackup,
  error,
}: {
  user: SessionUser;
  summary: { total: number; counts: Record<string, number> };
  lastBackup: number | null;
  error?: string;
}) {
  const tiles: Array<{ value: string; label: string }> = [
    { value: formatNumberId(summary.counts.users ?? 0), label: "Akun" },
    { value: formatNumberId(summary.counts.classes ?? 0), label: "Kelas" },
    { value: formatNumberId(summary.counts.students ?? 0), label: "Siswa" },
    { value: formatNumberId(summary.counts.schedules ?? 0), label: "Jadwal" },
    { value: formatNumberId(summary.counts.journals ?? 0), label: "Jurnal" },
    { value: formatNumberId(summary.counts.scores ?? 0), label: "Nilai" },
    {
      value: formatNumberId(summary.counts.attendance ?? 0),
      label: "Absensi",
    },
    { value: "JSON", label: backupFileName(Date.now()) },
  ];
  return (
    <Layout title="Backup & Restore" user={user} activeNav="admin-backup">
      <AdminHeader
        title="Backup & Restore"
        subtitle="Satu berkas JSON untuk seluruh data GezyTeach. Hanya admin yang bisa mengunduh & memulihkan."
      />

      {error && <Alert>{ERROR_MESSAGES[error] ?? error}</Alert>}

      <div class="gt-card mb-4 p-5">
        <div class="flex flex-wrap items-baseline justify-between gap-2">
          <h2 class="text-lg font-semibold">Unduh backup</h2>
          <p class="gt-muted text-sm">
            {formatNumberId(summary.total)} baris data · backup terakhir:{" "}
            {lastBackup ? formatBackupTime(lastBackup) : "belum pernah"}
          </p>
        </div>
        <div class="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
          {tiles.map((tile) => (
            <div class="gt-stat-tile">
              <p class="text-2xl font-bold leading-tight">{tile.value}</p>
              <p class="gt-muted break-all text-sm">{tile.label}</p>
            </div>
          ))}
        </div>
        <div class="mt-4 flex flex-wrap items-center gap-3">
          <a
            href="/app/admin/backup/download"
            class="gt-btn-primary inline-block px-4 py-2.5"
          >
            Unduh backup (.json)
          </a>
          <span class="gt-badge-amber rounded-full px-3 py-1.5 text-[13px] font-semibold">
            Berisi hash kata sandi. Simpan di tempat aman.
          </span>
        </div>
        <p class="gt-muted mt-3 text-sm">
          Sesi login tidak ikut dibackup. Jangan bagikan berkas ini ke
          sembarang orang.
        </p>
      </div>

      <form
        method="post"
        action="/app/admin/restore"
        enctype="multipart/form-data"
        class="gt-danger-card p-5"
      >
        <h2 class="text-lg font-semibold text-red-700 dark:text-red-300">
          Zona berbahaya · Pulihkan dari backup
        </h2>
        <div class="mt-3">
          <RestoreSteps active={1} />
        </div>
        <p class="mt-3 text-sm">
          Restore mengganti <b>SELURUH data</b> dan tidak bisa dibatalkan.
          Semua akun wajib login ulang. Unduh dulu backup kondisi saat ini.
        </p>

        <label
          id="gt-restore-dropzone"
          class="gt-dropzone gt-muted mt-4 block text-sm"
        >
          <input
            type="file"
            name="file"
            id="gt-restore-file"
            accept=".json,application/json"
            required
            class="sr-only"
          />
          <span id="gt-restore-file-label">
            Tarik berkas .json ke sini atau{" "}
            <span class="font-semibold text-indigo-600 dark:text-indigo-300">
              pilih berkas
            </span>
          </span>
        </label>

        <div class="mt-3 flex flex-wrap gap-2">
          <input
            type="text"
            name="confirmText"
            id="gt-restore-text"
            placeholder="Ketik RESTORE untuk melanjutkan"
            aria-label="Ketik RESTORE untuk melanjutkan"
            autocomplete="off"
            class="gt-input min-w-52 flex-1"
            style="width:auto"
          />
          <button
            type="submit"
            id="gt-restore-submit"
            class="gt-btn-primary px-4 py-2.5"
          >
            Lanjut ke ringkasan
          </button>
        </div>
      </form>

      <script
        dangerouslySetInnerHTML={{
          __html: `
(function () {
  var dropzone = document.getElementById("gt-restore-dropzone");
  var fileInput = document.getElementById("gt-restore-file");
  var fileLabel = document.getElementById("gt-restore-file-label");
  var textInput = document.getElementById("gt-restore-text");
  var submit = document.getElementById("gt-restore-submit");
  if (!dropzone || !fileInput || !textInput || !submit) return;
  function refresh() {
    var hasFile = fileInput.files && fileInput.files.length > 0;
    if (hasFile && fileLabel) {
      fileLabel.textContent = "Berkas terpilih: " + fileInput.files[0].name;
    }
    submit.disabled = !(hasFile && textInput.value === "RESTORE");
  }
  fileInput.addEventListener("change", refresh);
  textInput.addEventListener("input", refresh);
  ["dragenter", "dragover"].forEach(function (name) {
    dropzone.addEventListener(name, function (e) {
      e.preventDefault();
      dropzone.classList.add("gt-dropzone-dragging");
    });
  });
  ["dragleave", "drop"].forEach(function (name) {
    dropzone.addEventListener(name, function (e) {
      e.preventDefault();
      dropzone.classList.remove("gt-dropzone-dragging");
    });
  });
  dropzone.addEventListener("drop", function (e) {
    var files = e.dataTransfer && e.dataTransfer.files;
    if (files && files.length > 0) {
      try {
        var dt = new DataTransfer();
        dt.items.add(files[0]);
        fileInput.files = dt.files;
      } catch (err) {
        // Browser lama: biarkan pengguna memilih berkas lewat klik.
      }
      refresh();
    }
  });
  refresh();
})();
`,
        }}
      />
    </Layout>
  );
}

function ConfirmPage({
  user,
  token,
  data,
}: {
  user: SessionUser;
  token: string;
  data: BackupData;
}) {
  const { total, counts } = backupTableCounts(data);
  return (
    <Layout title="Konfirmasi Restore" user={user} activeNav="admin-backup">
      <AdminHeader
        title="Backup & Restore"
        subtitle="Periksa dulu isi berkasnya. Langkah ini masih bisa dibatalkan — data belum berubah apa pun."
      />
      <div class="gt-danger-card mb-4 p-5">
        <RestoreSteps active={2} />
        <h2 class="mt-4 text-lg font-semibold">Ringkasan berkas</h2>
        <p class="mt-2 text-sm">
          <span class="gt-muted">Diekspor pada: </span>
          <b>{formatBackupTime(data.exportedAt)}</b>
        </p>
        <p class="mt-1 text-sm">
          <span class="gt-muted">Total: </span>
          <b>{formatNumberId(total)} baris</b>
        </p>
        <div class="mt-3 space-y-1 text-sm">
          {Object.entries(counts)
            .filter(([, n]) => n > 0)
            .map(([key, n]) => (
              <p class="flex justify-between gap-3">
                <span>{BACKUP_TABLE_LABELS[key] ?? key}</span>
                <b>{formatNumberId(n)}</b>
              </p>
            ))}
        </div>
      </div>
      <form method="post" action="/app/admin/restore/confirm" class="gt-card p-5">
        <input type="hidden" name="token" value={token} />
        <div class="gt-badge-red rounded-lg px-3 py-2 text-sm">
          Setelah tombol di bawah ditekan, <b>seluruh data saat ini diganti</b>{" "}
          dengan isi berkas di atas dan <b>Anda langsung logout</b>.
        </div>
        <label class="mt-3 flex items-start gap-2 text-sm">
          <input type="checkbox" name="confirm" value="1" required class="mt-1" />
          <span>
            Saya sudah mengunduh backup kondisi saat ini dan yakin memulihkan
            backup ini.
          </span>
        </label>
        <button class="gt-btn-primary mt-3 w-full py-3">
          Ya, Pulihkan Sekarang
        </button>
        <a
          href="/app/admin/backup"
          class="gt-btn-secondary mt-2 block py-3 text-center"
        >
          Batalkan
        </a>
      </form>
    </Layout>
  );
}

async function renderBackupPage(user: SessionUser, error?: string) {
  const [summary, lastBackup] = await Promise.all([
    getBackupSummary(),
    lastBackupAt(),
  ]);
  return (
    <BackupPage
      user={user}
      summary={summary}
      lastBackup={lastBackup}
      error={error}
    />
  );
}

backupRoutes.get("/app/admin/backup", async (c) => {
  return c.html(
    await renderBackupPage(c.get("user"), c.req.query("error")),
  );
});

backupRoutes.get("/app/admin/backup/download", async (c) => {
  const user = c.get("user");
  const data = await exportBackupData();
  const { total } = backupTableCounts(data);
  await logForUser(
    user,
    "backup_data",
    `Mengunduh backup data (${total} baris, diekspor ${formatBackupTime(data.exportedAt)})`,
  );
  c.header("Content-Type", "application/json; charset=utf-8");
  c.header(
    "Content-Disposition",
    `attachment; filename="${backupFileName(data.exportedAt)}"`,
  );
  return c.body(JSON.stringify(data, null, 2));
});

/**
 * Langkah 1 restore: unggah berkas, validasi, tampilkan ringkasan.
 * Gerbangnya ketik RESTORE persis (menggantikan checkbox langkah 1 yang
 * lama, sesuai mockup; lebih sulit terklik tanpa sengaja). Konfirmasi
 * final di langkah 2 tetap checkbox + token sekali pakai.
 */
backupRoutes.post("/app/admin/restore", async (c) => {
  const user = c.get("user");
  const body = await c.req.parseBody();
  const renderError = async (error: string) =>
    c.html(await renderBackupPage(user, error), 400);

  if (String(body.confirmText ?? "") !== "RESTORE") {
    return renderError("restore_text_required");
  }
  const file = body.file;
  if (!(file instanceof File)) return renderError("no_file");
  let parsed: unknown;
  try {
    parsed = JSON.parse(await file.text());
  } catch {
    return renderError("invalid_file");
  }
  const validated = validateBackupData(parsed);
  if (!validated.ok) return renderError(validated.error);
  const token = createPendingRestore(validated.data, user.id);
  return c.html(
    <ConfirmPage user={user} token={token} data={validated.data} />,
  );
});

/** Langkah 2 restore: konfirmasi final, ganti data, bersihkan sesi. */
backupRoutes.post("/app/admin/restore/confirm", async (c) => {
  const user = c.get("user");
  const body = await c.req.parseBody();
  const renderError = async (error: string) =>
    c.html(await renderBackupPage(user, error), 400);

  if (body.confirm !== "1") return renderError("confirm_required");
  const token = String(body.token ?? "");
  const data = takePendingRestore(token, user.id);
  if (!data) return renderError("expired");

  const result = await restoreBackupData(data);
  if (!result.ok) return renderError("restore_failed");

  // Log dicatat SETELAH restore (tabel log sudah diganti isi backup), dengan
  // userId kosong supaya tidak menunjuk ke akun yang mungkin sudah tidak ada.
  await logActivity({
    userId: null,
    userName: user.name,
    userRole: "admin",
    action: "restore_data",
    detail: `Memulihkan data dari backup (diekspor ${formatBackupTime(data.exportedAt)})`,
  });

  deleteCookie(c, SESSION_COOKIE, { path: "/" });
  return c.redirect("/login?restored=1");
});
