import type { FC } from "hono/jsx";

/**
 * Field kata sandi/PIN dengan tombol mata lihat/sembunyikan
 * (permintaan Pak Gun 14 Des 2026: semua field password dikasih mata).
 *
 * Dipakai semua form sandi: login guru (lewat FormInput), ganti
 * password profil, tambah user + reset password admin, login PIN
 * siswa, dan ganti PIN siswa. Tombol type="button" (tidak pernah
 * submit), target sentuh 44px (CSS .gt-password-toggle), ikon SVG
 * mata/mata coret mengikuti warna teks tema gelap/terang.
 *
 * Perilaku toggle ada di PasswordToggleScript (dipasang sekali di
 * Layout, StudentLayout, dan halaman login siswa): klik hanya
 * mengubah type password<->text, nilai dan fokus tidak berubah
 * (mousedown tombol dicegah agar fokus/kursor di input tidak hilang).
 */

type PasswordFieldProps = {
  /** Id unik per halaman (label terhubung lewat for). */
  id: string;
  label: string;
  /** Kelas label; bawaan "gt-label", profil memakai "sr-only". */
  labelClass?: string;
  /** Kelas pembungkus luar (jarak bawah form). */
  wrapperClass?: string;
  name: string;
  placeholder?: string;
  autocomplete?: string;
  inputMode?: "numeric" | "text";
  required?: boolean;
  autofocus?: boolean;
};

const EyeIcon: FC = () => (
  <svg
    data-eye
    width="22"
    height="22"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    focusable="false"
  >
    <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
    <circle cx="12" cy="12" r="3" />
  </svg>
);

const EyeOffIcon: FC = () => (
  <svg
    data-eye-off
    hidden
    width="22"
    height="22"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    focusable="false"
  >
    <path d="M9.88 9.88a3 3 0 1 0 4.24 4.24" />
    <path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c6.5 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68" />
    <path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3.5 7 10 7a9.74 9.74 0 0 0 5.39-1.61" />
    <line x1="2" x2="22" y1="2" y2="22" />
  </svg>
);

export const PasswordField: FC<PasswordFieldProps> = ({
  id,
  label,
  labelClass = "gt-label",
  wrapperClass = "mb-4 block",
  name,
  placeholder,
  autocomplete,
  inputMode,
  required,
  autofocus,
}) => {
  return (
    <div class={wrapperClass}>
      <label for={id} class={labelClass}>
        {label}
      </label>
      <div class="gt-password-wrap">
        <input
          id={id}
          type="password"
          name={name}
          placeholder={placeholder}
          autocomplete={autocomplete}
          inputmode={inputMode}
          required={required}
          autofocus={autofocus}
          class="gt-input gt-password-input"
        />
        <button
          type="button"
          class="gt-password-toggle"
          data-password-toggle
          aria-label="Tampilkan kata sandi"
          aria-pressed="false"
          aria-controls={id}
        >
          <EyeIcon />
          <EyeOffIcon />
        </button>
      </div>
    </div>
  );
};

/**
 * Skrip toggle bersama (delegasi klik di document, jadi tombol di
 * dialog admin dan konten htmx ikut bekerja). Nilai input tidak
 * disentuh; fokus tetap di tempatnya karena mousedown pada tombol
 * dicegah (klik tetap jalan, termasuk sentuhan di HP).
 */
export const PasswordToggleScript: FC = () => (
  <script
    dangerouslySetInnerHTML={{
      __html: `
(function () {
  if (window.__gtPasswordToggle) return;
  window.__gtPasswordToggle = true;
  document.addEventListener("mousedown", function (event) {
    var btn = event.target.closest("[data-password-toggle]");
    if (btn) event.preventDefault();
  });
  document.addEventListener("click", function (event) {
    var btn = event.target.closest("[data-password-toggle]");
    if (!btn) return;
    var wrap = btn.closest(".gt-password-wrap");
    var input = wrap ? wrap.querySelector("input") : null;
    if (!input) return;
    var show = input.type === "password";
    input.type = show ? "text" : "password";
    btn.setAttribute("aria-label", show ? "Sembunyikan kata sandi" : "Tampilkan kata sandi");
    btn.setAttribute("aria-pressed", show ? "true" : "false");
    var eye = btn.querySelector("[data-eye]");
    var eyeOff = btn.querySelector("[data-eye-off]");
    if (eye) eye.hidden = show;
    if (eyeOff) eyeOff.hidden = !show;
  });
})();
`,
    }}
  />
);
