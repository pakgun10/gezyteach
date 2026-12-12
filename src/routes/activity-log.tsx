import { Hono } from "hono";
import { AdminHeader } from "../components/AdminHeader";
import { Icon, type IconName } from "../components/Brand";
import { Layout } from "../components/Layout";
import type { SessionUser } from "../services/auth.service";
import {
  activityActionLabel,
  formatLogTime,
  listActivityLogsForExport,
  listActivityLogsPage,
  type ActivityLogFilters,
} from "../services/activity-log.service";
import {
  LOG_CATEGORIES,
  formatNumberId,
  logActionTitle,
  logSecondaryLine,
  parseLogRangeDays,
  relativeTimeId,
} from "../utils/admin-ui";
import { toCsv } from "../utils/csv";

type AppContext = {
  Variables: { user: SessionUser };
};

export const activityLogRoutes = new Hono<AppContext>();

/** Nomor halaman ringkas: semua nomor bila sedikit, jendela + ellipsis bila banyak. */
function compactPageNumbers(
  page: number,
  totalPages: number,
): Array<number | "ellipsis"> {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, i) => i + 1);
  }
  const pages = new Set<number>([1, totalPages, page - 1, page, page + 1]);
  const sorted = [...pages].filter((p) => p >= 1 && p <= totalPages).sort((a, b) => a - b);
  const out: Array<number | "ellipsis"> = [];
  for (let i = 0; i < sorted.length; i++) {
    if (i > 0 && sorted[i]! - sorted[i - 1]! > 1) out.push("ellipsis");
    out.push(sorted[i]!);
  }
  return out;
}

/** Ikon + warna pil per jenis aksi, seperti mockup (masuk hijau, reset amber). */
function logIcon(action: string): { icon: IconName; class: string } {
  switch (action) {
    case "login":
      return {
        icon: "login",
        class:
          "bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300",
      };
    case "logout":
      return {
        icon: "logout",
        class:
          "bg-slate-200 text-slate-600 dark:bg-white/10 dark:text-slate-300",
      };
    case "login_gagal":
      return {
        icon: "login",
        class: "bg-red-100 text-red-700 dark:bg-red-500/20 dark:text-red-300",
      };
    case "reset_password_user":
    case "ubah_password_sendiri":
      return {
        icon: "key",
        class:
          "bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300",
      };
    case "buat_jurnal":
    case "simpan_jurnal":
      return {
        icon: "journal",
        class:
          "bg-violet-100 text-violet-700 dark:bg-violet-500/20 dark:text-violet-300",
      };
    case "simpan_absensi":
    case "hapus_absensi":
      return {
        icon: "check",
        class: "bg-sky-100 text-sky-700 dark:bg-sky-500/20 dark:text-sky-300",
      };
    case "buat_rencana_nilai":
    case "hapus_rencana_nilai":
    case "simpan_nilai":
      return {
        icon: "chart",
        class:
          "bg-indigo-100 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-300",
      };
    case "backup_data":
    case "restore_data":
      return {
        icon: "database",
        class:
          "bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300",
      };
    default:
      return {
        icon: "list",
        class:
          "bg-slate-200 text-slate-600 dark:bg-white/10 dark:text-slate-300",
      };
  }
}

type ParsedLogQuery = {
  q: string;
  role: string;
  category: string;
  range: string;
  filters: ActivityLogFilters;
};

function parseLogQuery(query: (key: string) => string | undefined): ParsedLogQuery {
  const q = query("q") ?? "";
  const roleParam = query("role") ?? "";
  const role = roleParam === "admin" || roleParam === "guru" ? roleParam : "";
  const categoryParam = query("category") ?? "";
  const category = LOG_CATEGORIES[categoryParam] ? categoryParam : "";
  const rangeParam = query("range");
  const rangeDays = parseLogRangeDays(rangeParam);
  const range = rangeDays === null ? "all" : String(rangeDays);
  return {
    q,
    role,
    category,
    range,
    filters: { q, role, category, rangeDays },
  };
}

function logHref(
  parsed: ParsedLogQuery,
  overrides: Partial<{ category: string; page: number }>,
): string {
  const params = new URLSearchParams({
    q: parsed.q,
    role: parsed.role,
    category: overrides.category ?? parsed.category,
    range: parsed.range,
  });
  if (overrides.page) params.set("page", String(overrides.page));
  return `/app/admin/logs?${params.toString()}`;
}

/**
 * Halaman Log Aktivitas. Hanya admin yang bisa membukanya: middleware
 * `requireAdmin` untuk `/app/admin/*` di index.ts sudah mengunci rute ini
 * (guru yang membuka URL langsung mendapat 403), jadi handler ini tidak
 * perlu memeriksa peran lagi.
 *
 * Yang dicatat: seluruh aksi guru & admin (login, kelola pengguna/sekolah/
 * kelas/siswa, jadwal, jurnal, absensi, nilai, perangkat, anekdot, ekspor).
 * Yang TIDAK dicatat: aktivitas siswa di portal /siswa, pembukaan halaman
 * log ini sendiri, dan ekspor CSV log (supaya log tidak membanjiri/
 * mengekspor dirinya sendiri berantai). Kata sandi, PIN siswa, dan token
 * tidak pernah masuk ke kolom detail.
 */
activityLogRoutes.get("/app/admin/logs", async (c) => {
  const user = c.get("user");
  const parsed = parseLogQuery((key) => c.req.query(key));
  const page = Math.max(Math.trunc(Number(c.req.query("page"))) || 1, 1);

  const { logs, pagination } = await listActivityLogsPage(parsed.filters, {
    page,
    pageSize: 25,
  });
  const firstRow =
    pagination.total === 0 ? 0 : (pagination.page - 1) * pagination.pageSize + 1;
  const lastRow = Math.min(pagination.page * pagination.pageSize, pagination.total);
  const pageNumbers = compactPageNumbers(pagination.page, pagination.totalPages);
  const exportParams = new URLSearchParams({
    q: parsed.q,
    role: parsed.role,
    category: parsed.category,
    range: parsed.range,
  });
  const now = Date.now();

  return c.html(
    <Layout title="Log Aktivitas" user={user} activeNav="admin-logs">
      <AdminHeader
        title="Log Aktivitas"
        subtitle="Seluruh aktivitas guru & admin. Waktu mengikuti waktu server."
        action={
          <a
            href={`/app/admin/logs/export.csv?${exportParams.toString()}`}
            class="gt-btn-outline px-4 py-2.5"
          >
            Ekspor CSV
          </a>
        }
      />

      <form
        method="get"
        action="/app/admin/logs"
        class="mb-3 flex flex-wrap gap-2"
        role="search"
      >
        {parsed.category && (
          <input type="hidden" name="category" value={parsed.category} />
        )}
        <input
          type="search"
          name="q"
          value={parsed.q}
          placeholder="Cari nama, aksi, atau detail..."
          aria-label="Cari log"
          class="gt-input min-w-52 flex-1"
          style="width:auto"
        />
        <select
          name="role"
          aria-label="Filter peran"
          class="gt-input"
          style="width:auto"
          onchange="this.form.submit()"
        >
          <option value="" selected={parsed.role === ""}>
            Semua peran
          </option>
          <option value="admin" selected={parsed.role === "admin"}>
            Admin
          </option>
          <option value="guru" selected={parsed.role === "guru"}>
            Guru
          </option>
        </select>
        <select
          name="range"
          aria-label="Filter rentang waktu"
          class="gt-input"
          style="width:auto"
          onchange="this.form.submit()"
        >
          <option value="7" selected={parsed.range === "7"}>
            7 hari terakhir
          </option>
          <option value="30" selected={parsed.range === "30"}>
            30 hari terakhir
          </option>
          <option value="90" selected={parsed.range === "90"}>
            90 hari terakhir
          </option>
          <option value="all" selected={parsed.range === "all"}>
            Semua waktu
          </option>
        </select>
        <button type="submit" class="sr-only">
          Cari
        </button>
      </form>

      <div class="mb-4 flex flex-wrap gap-2">
        <a
          href={logHref(parsed, { category: "" })}
          class={`gt-pill ${parsed.category === "" ? "gt-pill-active" : ""}`}
          aria-current={parsed.category === "" ? "page" : undefined}
        >
          Semua
        </a>
        {Object.entries(LOG_CATEGORIES).map(([key, cat]) => (
          <a
            href={logHref(parsed, { category: key })}
            class={`gt-pill ${parsed.category === key ? "gt-pill-active" : ""}`}
            aria-current={parsed.category === key ? "page" : undefined}
          >
            {cat.label}
          </a>
        ))}
      </div>

      <div class="gt-card overflow-hidden">
        {logs.map((log) => {
          const title = logActionTitle(log.action, activityActionLabel(log.action));
          const icon = logIcon(log.action);
          return (
            <div class="flex items-center gap-4 border-b border-slate-100 px-5 py-3.5 last:border-0 dark:border-white/5">
              <span class={`gt-log-icon ${icon.class}`} aria-hidden="true">
                <Icon name={icon.icon} />
              </span>
              <div class="min-w-0 flex-1">
                <p class="font-semibold">{title}</p>
                <p class="gt-muted truncate text-sm">
                  {logSecondaryLine({
                    title,
                    detail: log.detail,
                    userName: log.userName,
                  })}
                </p>
              </div>
              <span class="hidden shrink-0 rounded-full bg-indigo-100 px-3 py-1 text-[13px] font-medium capitalize text-indigo-700 dark:bg-indigo-500/25 dark:text-indigo-200 sm:inline-block">
                {log.userRole ?? "-"}
              </span>
              <span
                class="gt-muted w-24 shrink-0 text-right text-sm"
                title={formatLogTime(log.createdAt)}
              >
                {relativeTimeId(log.createdAt, now)}
              </span>
            </div>
          );
        })}
        {logs.length === 0 && (
          <div class="px-5 py-10 text-center">
            <p class="font-semibold">Belum ada log yang sesuai</p>
            <p class="gt-muted mx-auto mt-1 max-w-md text-sm">
              {parsed.range !== "all"
                ? `Tidak ada aktivitas dalam ${parsed.range} hari terakhir yang cocok dengan filter ini. Coba rentang "Semua waktu".`
                : "Log mulai tercatat setelah fitur ini di-deploy; aktivitas lama tidak bisa ditampilkan."}
            </p>
          </div>
        )}

        {pagination.total > 0 && (
          <div class="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 px-5 py-3.5 dark:border-white/5">
            <p class="gt-muted text-sm">
              Menampilkan {formatNumberId(firstRow)}–{formatNumberId(lastRow)}{" "}
              dari {formatNumberId(pagination.total)} log
            </p>
            {pagination.totalPages > 1 && (
              <nav
                class="flex flex-wrap items-center gap-1.5"
                aria-label="Navigasi halaman log"
              >
                {pageNumbers.map((item) =>
                  item === "ellipsis" ? (
                    <span class="gt-muted px-1" aria-hidden="true">
                      …
                    </span>
                  ) : (
                    <a
                      class={`gt-pill px-3.5 ${item === pagination.page ? "gt-pill-active" : ""}`}
                      href={logHref(parsed, { page: item })}
                      aria-current={item === pagination.page ? "page" : undefined}
                    >
                      {item}
                    </a>
                  ),
                )}
              </nav>
            )}
          </div>
        )}
      </div>
    </Layout>,
  );
});

/**
 * Ekspor CSV log yang menghormati filter aktif. Sengaja TIDAK dicatat ke
 * log itu sendiri (sama seperti membuka halaman log), supaya ekspor tidak
 * mengekspor dirinya berantai. Sel diamankan dari formula injection oleh
 * toCsv. Di bawah /app/admin/*, jadi khusus admin.
 */
activityLogRoutes.get("/app/admin/logs/export.csv", async (c) => {
  const parsed = parseLogQuery((key) => c.req.query(key));
  const logs = await listActivityLogsForExport(parsed.filters);
  const csv = toCsv(
    ["Waktu", "Nama", "Peran", "Aksi", "Detail"],
    logs.map((log) => [
      formatLogTime(log.createdAt),
      log.userName,
      log.userRole ?? "",
      activityActionLabel(log.action),
      log.detail,
    ]),
  );
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const fileName = `log-aktivitas-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.csv`;
  c.header("Content-Type", "text/csv; charset=utf-8");
  c.header("Content-Disposition", `attachment; filename="${fileName}"`);
  // BOM supaya Excel membaca UTF-8 (nama/detail Bahasa Indonesia) dengan benar.
  return c.body(`\uFEFF${csv}`);
});
