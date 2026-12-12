import { Hono } from "hono";
import { AdminHeader } from "../components/AdminHeader";
import { Alert } from "../components/Alert";
import { ADMIN_ITEMS, Icon } from "../components/Brand";
import { Layout } from "../components/Layout";
import type { SessionUser, UserRole } from "../services/auth.service";
import {
  createUser,
  deleteUser,
  getUserById,
  listUsers,
  resetPassword,
  updateUser,
} from "../services/user.service";
import { logForUser } from "../services/activity-log.service";
import { isSeedAccountEmail } from "../utils/admin-ui";

type AppContext = {
  Variables: { user: SessionUser };
};

export const adminRoutes = new Hono<AppContext>();

const ERROR_MESSAGES: Record<string, string> = {
  email_taken: "Email sudah dipakai oleh user lain.",
  too_short: "Password minimal 8 karakter.",
  invalid: "Nama dan email wajib diisi.",
  last_admin: "Tidak bisa mengubah/menghapus admin terakhir.",
  not_found: "User tidak ditemukan.",
};

/**
 * Landing Administrasi (/app/admin): tujuan item bottombar HP dan
 * breadcrumb "Administrasi". Berisi 5 kartu submenu urutan Pak Gun.
 * Rute ini di bawah /app/admin/* + requireAdmin di index.ts, jadi guru
 * yang membuka URL langsung ditolak 403.
 */
function AdminLandingPage({ currentUser }: { currentUser: SessionUser }) {
  return (
    <Layout title="Administrasi" user={currentUser} activeNav="admin">
      <div class="mb-5">
        <h1 class="text-[28px] font-bold leading-tight tracking-tight">
          Administrasi
        </h1>
        <p class="gt-muted mt-0.5 text-sm">
          Pengaturan sekolah dan akun. Hanya untuk admin.
        </p>
      </div>
      <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {ADMIN_ITEMS.map((item) => (
          <a
            href={item.href}
            class="gt-card gt-card-hover flex items-start gap-4 p-5"
          >
            <span class="gt-icon-badge gt-icon-indigo shrink-0">
              <Icon name={item.icon} class="h-5 w-5" />
            </span>
            <span class="min-w-0">
              <span class="block font-semibold">{item.label}</span>
              <span class="gt-muted mt-0.5 block text-sm">
                {item.description}
              </span>
            </span>
          </a>
        ))}
      </div>
    </Layout>
  );
}

type UserRow = Awaited<ReturnType<typeof listUsers>>[number];

function RolePill({ role }: { role: string }) {
  return (
    <span class="inline-block rounded-full bg-indigo-100 px-3 py-1 text-[13px] font-medium text-indigo-700 dark:bg-indigo-500/25 dark:text-indigo-200">
      {role === "admin" ? "Admin" : "Guru"}
    </span>
  );
}

function UserFormFields({
  user,
  withPassword,
}: {
  user?: UserRow;
  withPassword?: boolean;
}) {
  return (
    <>
      <label class="mb-3 block">
        <span class="gt-label">Nama</span>
        <input
          type="text"
          name="name"
          value={user?.name ?? ""}
          placeholder="Nama"
          required
          class="gt-input"
        />
      </label>
      <label class="mb-3 block">
        <span class="gt-label">Email</span>
        <input
          type="email"
          name="email"
          value={user?.email ?? ""}
          placeholder="Email"
          required
          class="gt-input"
        />
      </label>
      <label class="mb-3 block">
        <span class="gt-label">NIP (opsional)</span>
        <input
          type="text"
          name="nip"
          value={user?.nip ?? ""}
          placeholder="NIP (opsional)"
          class="gt-input"
        />
      </label>
      {withPassword && (
        <label class="mb-3 block">
          <span class="gt-label">Password</span>
          <input
            type="password"
            name="password"
            placeholder="Password (min. 8 karakter)"
            autocomplete="new-password"
            required
            class="gt-input"
          />
        </label>
      )}
    </>
  );
}

function RoleSelect({
  user,
  locked,
}: {
  user?: UserRow;
  locked?: boolean;
}) {
  return (
    <label class="mb-4 block">
      <span class="gt-label">Peran</span>
      {locked && user && (
        <input type="hidden" name="role" value={user.role} />
      )}
      <select name="role" disabled={locked} class="gt-input">
        <option value="guru" selected={!user || user.role === "guru"}>
          Guru
        </option>
        <option value="admin" selected={user?.role === "admin"}>
          Admin
        </option>
      </select>
      {locked && (
        <span class="gt-muted mt-1 block text-xs">
          Peran akun sendiri tidak bisa diubah.
        </span>
      )}
    </label>
  );
}

function DialogShell({
  id,
  title,
  children,
}: {
  id: string;
  title: string;
  children: any;
}) {
  return (
    <dialog id={id} class="gt-dialog" aria-label={title}>
      <div class="mb-4 flex items-start justify-between gap-3">
        <h2 class="text-lg font-semibold">{title}</h2>
        <button
          type="button"
          data-close-dialog
          aria-label="Tutup"
          class="gt-btn-outline px-3 py-1.5"
        >
          ✕
        </button>
      </div>
      {children}
    </dialog>
  );
}

function AdminUsersPage({
  currentUser,
  users,
  totalAdmin,
  totalGuru,
  q,
  roleFilter,
  error,
  success,
}: {
  currentUser: SessionUser;
  users: UserRow[];
  totalAdmin: number;
  totalGuru: number;
  q: string;
  roleFilter: string;
  error?: string;
  success?: string;
}) {
  const total = totalAdmin + totalGuru;
  const pillHref = (role: string) =>
    `/app/admin/users?q=${encodeURIComponent(q)}&role=${encodeURIComponent(role)}`;
  const pillClass = (role: string) =>
    `gt-pill ${roleFilter === role ? "gt-pill-active" : ""}`;

  return (
    <Layout title="Kelola User" user={currentUser} activeNav="admin-users">
      <AdminHeader
        title="Kelola User"
        subtitle={`${total} akun terdaftar · ${totalAdmin} admin, ${totalGuru} guru`}
        action={
          <button
            type="button"
            data-open-dialog="dialog-tambah-user"
            class="gt-btn-primary px-4 py-2.5"
          >
            + Tambah User
          </button>
        }
      />

      {success && <Alert variant="success">{success}</Alert>}
      {error && (
        <Alert variant="error">
          {ERROR_MESSAGES[error] ?? "Terjadi kesalahan."}
        </Alert>
      )}

      <div class="mb-4 flex flex-wrap items-center gap-2">
        <form
          method="get"
          action="/app/admin/users"
          class="min-w-52 flex-1"
          role="search"
        >
          {roleFilter && (
            <input type="hidden" name="role" value={roleFilter} />
          )}
          <input
            type="search"
            name="q"
            value={q}
            placeholder="Cari nama, email, atau NIP..."
            aria-label="Cari nama, email, atau NIP"
            class="gt-input"
          />
        </form>
        <a href={pillHref("")} class={pillClass("")}>
          Semua {total}
        </a>
        <a href={pillHref("admin")} class={pillClass("admin")}>
          Admin {totalAdmin}
        </a>
        <a href={pillHref("guru")} class={pillClass("guru")}>
          Guru {totalGuru}
        </a>
      </div>

      <div class="gt-card overflow-x-auto">
        <table class="w-full min-w-[640px] text-left">
          <thead>
            <tr class="gt-muted border-b border-slate-200 text-xs uppercase tracking-wide dark:border-white/10">
              <th class="px-5 py-3 font-medium">User</th>
              <th class="px-5 py-3 font-medium">NIP</th>
              <th class="px-5 py-3 font-medium">Role</th>
              <th class="px-5 py-3">
                <span class="sr-only">Aksi</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {users.map((u) => {
              const isSelf = u.id === currentUser.id;
              return (
                <tr class="border-b border-slate-100 last:border-0 dark:border-white/5">
                  <td class="px-5 py-3.5">
                    <p class="flex flex-wrap items-center gap-2 font-semibold">
                      <span class="break-words">{u.name}</span>
                      {isSeedAccountEmail(u.email) && (
                        <span class="gt-badge-amber rounded-full px-2 py-0.5 text-xs font-semibold">
                          Akun bawaan
                        </span>
                      )}
                      {isSelf && (
                        <span class="rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-semibold text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300">
                          Anda
                        </span>
                      )}
                    </p>
                    <p class="gt-muted break-all text-sm">{u.email}</p>
                  </td>
                  <td class="gt-muted px-5 py-3.5 text-sm">{u.nip || "—"}</td>
                  <td class="px-5 py-3.5">
                    <RolePill role={u.role} />
                  </td>
                  <td class="whitespace-nowrap px-5 py-3.5 text-right">
                    <button
                      type="button"
                      data-open-dialog={`dialog-edit-user-${u.id}`}
                      class="gt-btn-outline"
                    >
                      Edit
                    </button>
                    {!isSelf && (
                      <button
                        type="button"
                        data-menu-button={`menu-user-${u.id}`}
                        aria-haspopup="menu"
                        aria-label={`Aksi lain untuk ${u.name}`}
                        class="gt-btn-outline ml-2 px-3"
                      >
                        …
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
            {users.length === 0 && (
              <tr>
                <td colspan={4} class="px-5 py-8 text-center">
                  <p class="font-semibold">Tidak ada user yang cocok</p>
                  <p class="gt-muted mt-1 text-sm">
                    Coba kata kunci atau filter peran yang lain.
                  </p>
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Menu "…" di luar tabel supaya tidak terpotong gulir menyamping. */}
      {users
        .filter((u) => u.id !== currentUser.id)
        .map((u) => (
          <div id={`menu-user-${u.id}`} class="gt-menu" role="menu" hidden>
            <button
              type="button"
              role="menuitem"
              data-open-dialog={`dialog-edit-user-${u.id}`}
              class="gt-menu-item"
            >
              Edit data
            </button>
            <button
              type="button"
              role="menuitem"
              data-open-dialog={`dialog-reset-user-${u.id}`}
              class="gt-menu-item"
            >
              Reset password
            </button>
            <div class="gt-menu-separator"></div>
            <button
              type="button"
              role="menuitem"
              hx-delete={`/app/admin/users/${u.id}`}
              hx-confirm={`Hapus user "${u.name}"? Semua data (kelas, siswa, jadwal, dst) milik user ini akan ikut terhapus.`}
              hx-target="body"
              class="gt-menu-item gt-menu-item-danger"
            >
              Hapus user...
            </button>
          </div>
        ))}

      <DialogShell id="dialog-tambah-user" title="Tambah User">
        <form method="post" action="/app/admin/users">
          <UserFormFields withPassword />
          <RoleSelect />
          <button type="submit" class="gt-btn-primary w-full py-3">
            Tambah User
          </button>
        </form>
      </DialogShell>

      {users.map((u) => (
        <DialogShell id={`dialog-edit-user-${u.id}`} title="Edit data">
          <form method="post" action={`/app/admin/users/${u.id}`}>
            <UserFormFields user={u} />
            <RoleSelect user={u} locked={u.id === currentUser.id} />
            <button type="submit" class="gt-btn-primary w-full py-3">
              Simpan Perubahan
            </button>
          </form>
        </DialogShell>
      ))}

      {users
        .filter((u) => u.id !== currentUser.id)
        .map((u) => (
          <DialogShell
            id={`dialog-reset-user-${u.id}`}
            title="Reset password"
          >
            <p class="gt-muted mb-4 text-sm">
              Password baru untuk <b>{u.name}</b> ({u.email}). Password lama
              langsung tidak berlaku.
            </p>
            <form
              method="post"
              action={`/app/admin/users/${u.id}/reset-password`}
            >
              <label class="mb-4 block">
                <span class="gt-label">Password baru</span>
                <input
                  type="password"
                  name="newPassword"
                  placeholder="Password baru (min. 8 karakter)"
                  autocomplete="new-password"
                  required
                  class="gt-input"
                />
              </label>
              <button type="submit" class="gt-btn-primary w-full py-3">
                Reset password
              </button>
            </form>
          </DialogShell>
        ))}

      <script
        dangerouslySetInnerHTML={{
          __html: `
(function () {
  function closeMenus() {
    document.querySelectorAll(".gt-menu").forEach(function (m) { m.hidden = true; });
  }
  document.querySelectorAll("[data-open-dialog]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      closeMenus();
      var dlg = document.getElementById(btn.getAttribute("data-open-dialog"));
      if (dlg && typeof dlg.showModal === "function") dlg.showModal();
    });
  });
  document.querySelectorAll("[data-close-dialog]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      var dlg = btn.closest("dialog");
      if (dlg) dlg.close();
    });
  });
  document.querySelectorAll("dialog.gt-dialog").forEach(function (dlg) {
    dlg.addEventListener("click", function (e) {
      if (e.target === dlg) dlg.close();
    });
  });
  document.querySelectorAll("[data-menu-button]").forEach(function (btn) {
    btn.addEventListener("click", function (e) {
      e.stopPropagation();
      var menu = document.getElementById(btn.getAttribute("data-menu-button"));
      if (!menu) return;
      var wasHidden = menu.hidden;
      closeMenus();
      if (!wasHidden) return;
      menu.hidden = false;
      var r = btn.getBoundingClientRect();
      var w = menu.offsetWidth;
      var h = menu.offsetHeight;
      var left = Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8));
      var top = r.bottom + 6;
      if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 6);
      menu.style.left = left + "px";
      menu.style.top = top + "px";
    });
  });
  document.addEventListener("click", function (e) {
    if (!e.target.closest(".gt-menu")) closeMenus();
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") closeMenus();
  });
  window.addEventListener("resize", closeMenus);
  window.addEventListener("scroll", closeMenus, true);
})();
`,
        }}
      />
    </Layout>
  );
}

adminRoutes.get("/app/admin", (c) => {
  return c.html(<AdminLandingPage currentUser={c.get("user")} />);
});

adminRoutes.get("/app/admin/users", async (c) => {
  const currentUser = c.get("user");
  const allUsers = await listUsers();
  const q = (c.req.query("q") ?? "").trim();
  const roleParam = c.req.query("role") ?? "";
  const roleFilter =
    roleParam === "admin" || roleParam === "guru" ? roleParam : "";
  const needle = q.toLowerCase();
  const users = allUsers.filter((u) => {
    if (roleFilter && u.role !== roleFilter) return false;
    if (!needle) return true;
    return (
      u.name.toLowerCase().includes(needle) ||
      u.email.toLowerCase().includes(needle) ||
      (u.nip ?? "").toLowerCase().includes(needle)
    );
  });
  return c.html(
    <AdminUsersPage
      currentUser={currentUser}
      users={users}
      totalAdmin={allUsers.filter((u) => u.role === "admin").length}
      totalGuru={allUsers.filter((u) => u.role === "guru").length}
      q={q}
      roleFilter={roleFilter}
      error={c.req.query("error")}
      success={c.req.query("success")}
    />,
  );
});

adminRoutes.post("/app/admin/users", async (c) => {
  const body = await c.req.parseBody();
  const name = String(body.name ?? "").trim();
  const email = String(body.email ?? "").trim();
  const nip = String(body.nip ?? "").trim();
  const password = String(body.password ?? "");
  const role = (
    String(body.role ?? "guru") === "admin" ? "admin" : "guru"
  ) as UserRole;

  const result = await createUser({ name, email, nip, password, role });

  if (!result.ok) {
    return c.redirect(`/app/admin/users?error=${result.error}`);
  }

  await logForUser(
    c.get("user"),
    "buat_user",
    `Menambah pengguna ${name} (${email}, peran ${role})`,
  );
  return c.redirect("/app/admin/users?success=User berhasil ditambahkan.");
});

adminRoutes.post("/app/admin/users/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await c.req.parseBody();
  const name = String(body.name ?? "").trim();
  const email = String(body.email ?? "").trim();
  const nip = String(body.nip ?? "").trim();
  const role = (
    String(body.role ?? "guru") === "admin" ? "admin" : "guru"
  ) as UserRole;

  const result = await updateUser(id, { name, email, nip, role });

  if (!result.ok) {
    return c.redirect(`/app/admin/users?error=${result.error}`);
  }

  await logForUser(
    c.get("user"),
    "ubah_user",
    `Mengubah pengguna ${name} (${email}, peran ${role})`,
  );
  return c.redirect("/app/admin/users?success=User berhasil diperbarui.");
});

adminRoutes.post("/app/admin/users/:id/reset-password", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await c.req.parseBody();
  const newPassword = String(body.newPassword ?? "");

  const result = await resetPassword(id, newPassword);

  if (!result.ok) {
    return c.redirect(`/app/admin/users?error=${result.error}`);
  }

  const target = await getUserById(id);
  await logForUser(
    c.get("user"),
    "reset_password_user",
    `Mereset password pengguna ${target?.name ?? `ID ${id}`}`,
  );
  return c.redirect("/app/admin/users?success=Password berhasil direset.");
});

adminRoutes.delete("/app/admin/users/:id", async (c) => {
  const currentUser = c.get("user");
  const id = Number(c.req.param("id"));

  if (id === currentUser.id) {
    c.header("HX-Redirect", "/app/admin/users?error=invalid");
    return c.body(null);
  }

  const target = await getUserById(id);
  const result = await deleteUser(id);

  if (result.ok) {
    await logForUser(
      currentUser,
      "hapus_user",
      `Menghapus pengguna ${target?.name ?? `ID ${id}`}`,
    );
  }

  c.header(
    "HX-Redirect",
    result.ok
      ? "/app/admin/users?success=User berhasil dihapus."
      : `/app/admin/users?error=${result.error}`,
  );
  return c.body(null);
});
