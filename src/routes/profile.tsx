import { Hono } from "hono";
import { Alert } from "../components/Alert";
import { Layout } from "../components/Layout";
import type { SessionUser } from "../services/auth.service";
import { changePassword } from "../services/auth.service";
import { logForUser } from "../services/activity-log.service";

type AppContext = {
  Variables: { user: SessionUser };
};

export const profileRoutes = new Hono<AppContext>();

/**
 * Profil hanya berisi profil (keputusan Pak Gun 12 Des 2026): kartu
 * identitas + ganti password + keluar. Menu admin yang dulu menempel di
 * sini pindah ke grup Administrasi (sidebar / landing /app/admin).
 */
function ProfilePage({
  user,
  error,
  success,
}: {
  user: SessionUser;
  error?: string;
  success?: boolean;
}) {
  const initial = user.name.trim().charAt(0).toUpperCase() || "G";
  return (
    <Layout title="Profil saya" user={user} activeNav="profile">
      <div class="mb-5">
        <h1 class="text-[28px] font-bold leading-tight tracking-tight">
          Profil saya
        </h1>
        <p class="gt-muted mt-0.5 text-sm">Kelola akun pribadi dan keamanan.</p>
      </div>

      <div class="gt-card mb-4 flex flex-wrap items-center gap-5 p-5">
        <span
          class="flex h-20 w-20 shrink-0 items-center justify-center rounded-full bg-indigo-100 text-3xl font-bold text-indigo-700 dark:bg-indigo-500/25 dark:text-indigo-100"
          aria-hidden="true"
        >
          {initial}
        </span>
        <div class="min-w-0">
          <p class="flex flex-wrap items-center gap-2 text-xl font-bold">
            <span class="break-words">{user.name}</span>
            <span class="rounded-full bg-indigo-100 px-2.5 py-0.5 text-xs font-semibold text-indigo-700 dark:bg-indigo-500/25 dark:text-indigo-200">
              {user.role === "admin" ? "Admin" : "Guru"}
            </span>
          </p>
          <div class="mt-3 grid grid-cols-1 gap-x-14 gap-y-3 sm:grid-cols-2">
            <div class="min-w-0">
              <p class="gt-muted text-sm">Email</p>
              <p class="break-all font-medium">{user.email}</p>
            </div>
            <div class="min-w-0">
              <p class="gt-muted text-sm">NIP</p>
              <p class="break-all font-medium">{user.nip || "Belum diatur"}</p>
            </div>
          </div>
        </div>
      </div>

      <div class="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div>
          <div class="gt-card p-5">
            <h2 class="mb-4 text-lg font-semibold">Ganti password</h2>

            {success && <Alert variant="success">Password berhasil diubah.</Alert>}
            {error === "invalid_current" && (
              <Alert variant="error">Password saat ini salah.</Alert>
            )}
            {error === "too_short" && (
              <Alert variant="error">Password baru minimal 8 karakter.</Alert>
            )}
            {error === "mismatch" && (
              <Alert variant="error">Konfirmasi password baru tidak sama.</Alert>
            )}

            <form method="post" action="/app/profile/password">
              <label class="mb-3 block">
                <span class="sr-only">Password saat ini</span>
                <input
                  type="password"
                  name="currentPassword"
                  placeholder="Password saat ini"
                  autocomplete="current-password"
                  required
                  autofocus
                  class="gt-input"
                />
              </label>
              <label class="mb-2 block">
                <span class="sr-only">Password baru (min. 8 karakter)</span>
                <input
                  type="password"
                  name="newPassword"
                  id="gt-new-password"
                  placeholder="Password baru (min. 8 karakter)"
                  autocomplete="new-password"
                  required
                  class="gt-input"
                />
              </label>
              <div
                class="gt-strength-track mb-1.5"
                role="meter"
                aria-label="Kekuatan password baru"
                aria-valuemin={0}
                aria-valuemax={4}
                aria-valuenow={0}
                id="gt-strength-meter"
              >
                <div class="gt-strength-bar" id="gt-strength-bar"></div>
              </div>
              <p class="gt-muted mb-3 text-sm" id="gt-strength-text">
                Kekuatan: —. Minimal 8 karakter.
              </p>
              <label class="mb-4 block">
                <span class="sr-only">Konfirmasi password baru</span>
                <input
                  type="password"
                  name="confirmPassword"
                  placeholder="Konfirmasi password baru"
                  autocomplete="new-password"
                  required
                  class="gt-input"
                />
              </label>
              <button type="submit" class="gt-btn-primary w-full py-3 transition">
                Simpan password
              </button>
            </form>
          </div>

          <form method="post" action="/logout">
            <button
              type="submit"
              class="gt-btn-secondary mt-4 w-full py-3 transition"
            >
              Keluar
            </button>
          </form>
        </div>
      </div>

      <script
        dangerouslySetInnerHTML={{
          __html: `
(function () {
  var input = document.getElementById("gt-new-password");
  var bar = document.getElementById("gt-strength-bar");
  var text = document.getElementById("gt-strength-text");
  var meter = document.getElementById("gt-strength-meter");
  if (!input || !bar || !text) return;
  // Cerminan passwordStrength() di src/utils/admin-ui.ts (petunjuk saja,
  // aturan server tetap minimal 8 karakter).
  function strength(pw) {
    if (!pw) return { score: 0, label: "\\u2014", hint: "Minimal 8 karakter." };
    var classes = [/[a-z]/, /[A-Z]/, /\\d/, /[^A-Za-z0-9]/].filter(function (re) {
      return re.test(pw);
    }).length;
    var score = pw.length >= 8 ? 2 : 1;
    if (pw.length >= 12) score += 1;
    if (classes >= 3) score += 1;
    if (pw.length < 8) score = 1;
    score = Math.min(score, 4);
    var label = score <= 1 ? "lemah" : score === 2 ? "sedang" : score === 3 ? "cukup kuat" : "kuat";
    var hint;
    if (pw.length < 8) hint = "Minimal 8 karakter.";
    else if (!/\\d/.test(pw) && !/[^A-Za-z0-9]/.test(pw)) hint = "Tambahkan angka atau simbol.";
    else if (classes < 3) hint = "Campur huruf besar, angka, atau simbol.";
    else if (pw.length < 12) hint = "Lebih panjang lebih aman.";
    else hint = "Sudah bagus.";
    return { score: score, label: label, hint: hint };
  }
  var colors = ["#f59e0b", "#ef4444", "#f59e0b", "#84cc16", "#10b981"];
  input.addEventListener("input", function () {
    var s = strength(input.value);
    bar.style.width = (s.score * 25) + "%";
    bar.style.backgroundColor = colors[s.score];
    text.textContent = "Kekuatan: " + s.label + ". " + s.hint;
    if (meter) meter.setAttribute("aria-valuenow", String(s.score));
  });
})();
`,
        }}
      />
    </Layout>
  );
}

profileRoutes.get("/app/profile", (c) => {
  const user = c.get("user");
  return c.html(<ProfilePage user={user} />);
});

profileRoutes.post("/app/profile/password", async (c) => {
  const user = c.get("user");
  const body = await c.req.parseBody();

  const currentPassword = String(body.currentPassword ?? "");
  const newPassword = String(body.newPassword ?? "");
  const confirmPassword = String(body.confirmPassword ?? "");

  if (newPassword !== confirmPassword) {
    return c.html(<ProfilePage user={user} error="mismatch" />, 400);
  }

  const result = await changePassword(user.id, currentPassword, newPassword);

  if (!result.ok) {
    return c.html(<ProfilePage user={user} error={result.error} />, 400);
  }

  await logForUser(user, "ubah_password_sendiri", "Mengubah password sendiri");
  return c.html(<ProfilePage user={user} success />);
});
