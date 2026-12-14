/**
 * Tes tombol mata lihat/sembunyikan kata sandi (1.3.1).
 *
 * - Render PasswordField + FormInput type=password: input password,
 *   tombol type="button" aria-label "Tampilkan kata sandi", ikon
 *   mata tampil + mata coret tersembunyi, label terhubung id.
 * - Audit sumber: tidak ada input password mentah di luar komponen
 *   bersama; 9 pemakaian langsung PasswordField (profil 3, admin 2,
 *   login PIN siswa 1, ganti PIN siswa 3) + login guru lewat
 *   FormInput = 10 field (reset admin dirender per user).
 * - Skrip toggle terpasang di Layout, StudentLayout, login siswa;
 *   CSS target sentuh 44px.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

function read(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

describe("PasswordField", () => {
  test("render input + tombol mata type=button ber-aria-label", async () => {
    const { PasswordField } = await import(
      "../src/components/PasswordInput"
    );
    const html = await (
      <PasswordField
        id="uji-sandi"
        label="Password"
        name="password"
        autocomplete="current-password"
        required
      />
    ).toString();
    expect(html).toContain('id="uji-sandi"');
    expect(html).toContain('type="password"');
    expect(html).toContain('name="password"');
    expect(html).toContain('for="uji-sandi"');
    expect(html).toContain('type="button"');
    expect(html).toContain('aria-label="Tampilkan kata sandi"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('aria-controls="uji-sandi"');
    expect(html).toContain("data-password-toggle");
    expect(html).toContain("data-eye");
    expect(html).toContain("data-eye-off");
    expect(html).toContain("gt-password-toggle");
  });

  test("FormInput type=password ikut bermata, type lain tidak", async () => {
    const { FormInput } = await import("../src/components/FormInput");
    const sandi = await (
      <FormInput label="Password" name="password" type="password" required />
    ).toString();
    expect(sandi).toContain('aria-label="Tampilkan kata sandi"');
    expect(sandi).toContain('id="gt-field-password"');
    const teks = await (
      <FormInput label="Email" name="email" type="email" required />
    ).toString();
    expect(teks).not.toContain("data-password-toggle");
  });

  test("skrip toggle: ubah type + aria, mousedown dicegah (fokus tetap)", async () => {
    const { PasswordToggleScript } = await import(
      "../src/components/PasswordInput"
    );
    const html = await (<PasswordToggleScript />).toString();
    expect(html).toContain("Sembunyikan kata sandi");
    expect(html).toContain("Tampilkan kata sandi");
    expect(html).toContain('input.type = show ? "text" : "password"');
    expect(html).toContain("event.preventDefault()");
    expect(html).not.toContain("input.value");
  });
});

describe("audit field sandi di sumber", () => {
  const routeFiles = [
    "src/routes/auth.tsx",
    "src/routes/profile.tsx",
    "src/routes/admin.tsx",
    "src/routes/student-auth.tsx",
    "src/routes/student-portal.tsx",
  ];

  test("tidak ada input password mentah di rute (semua lewat komponen)", () => {
    for (const file of routeFiles.slice(1)) {
      expect(read(file)).not.toContain('<input\n                  type="password"');
      expect(read(file)).not.toMatch(/<input[^>]*type="password"/s);
    }
    // Login guru: FormInput type="password" (didelegasikan bermata).
    expect(read("src/routes/auth.tsx")).toContain('type="password"');
  });

  test("jumlah pemakaian PasswordField langsung = 9 (+1 login guru)", () => {
    const counts = routeFiles.map(
      (file) => (read(file).match(/<PasswordField/g) ?? []).length,
    );
    // auth 0 (FormInput), profil 3, admin 2, login PIN 1, ganti PIN 3.
    expect(counts).toEqual([0, 3, 2, 1, 3]);
  });

  test("skrip terpasang di Layout, StudentLayout, login siswa", () => {
    expect(read("src/components/Layout.tsx")).toContain(
      "<PasswordToggleScript />",
    );
    expect(read("src/components/StudentLayout.tsx")).toContain(
      "<PasswordToggleScript />",
    );
    expect(read("src/routes/student-auth.tsx")).toContain(
      "<PasswordToggleScript />",
    );
  });

  test("CSS tombol mata target sentuh minimal 44px", () => {
    const css = read("src/static/input.css");
    expect(css).toContain(".gt-password-toggle");
    expect(css).toContain("min-width: 44px");
    expect(css).toContain("min-height: 44px");
    expect(css).toContain(".gt-password-toggle svg[hidden]");
  });
});
