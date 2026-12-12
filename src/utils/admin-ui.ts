/**
 * Logika murni untuk atur ulang UI Administrasi + Profil (mockup Pak Gun
 * 12 Des 2026). Sengaja tanpa impor DB supaya bisa dites unit langsung.
 */

/** Angka format Indonesia: pemisah ribuan titik (8.490, 7.046). */
export function formatNumberId(n: number): string {
  return Math.trunc(n)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ".");
}

/**
 * Heuristik "Akun bawaan": akun seed awal GezyTeach memakai email
 * guru@gezyteach.local (SEED_EMAIL di src/db/seed.ts); di live emailnya
 * guru@gezyteach.web.id. Tidak ada kolom penanda di DB, jadi pola sempit
 * ini saja yang dikenali — email guru lain tidak akan ikut terlabeli.
 */
export function isSeedAccountEmail(email: string): boolean {
  return /^guru@gezyteach\.(local|web\.id)$/i.test(email.trim());
}

export type PasswordStrength = {
  /** 0 (kosong) .. 4 (kuat), untuk lebar batang meter. */
  score: number;
  label: string;
  hint: string;
};

/**
 * Kekuatan kata sandi untuk meter di Profil. Murni petunjuk visual:
 * aturan server tetap hanya minimal 8 karakter. Skor dari panjang +
 * variasi karakter (huruf kecil/besar/angka/simbol), dihitung jujur —
 * kata sandi pendek tidak akan pernah tampil "kuat".
 */
export function passwordStrength(password: string): PasswordStrength {
  if (!password) {
    return { score: 0, label: "—", hint: "Minimal 8 karakter." };
  }
  const classes = [
    /[a-z]/.test(password),
    /[A-Z]/.test(password),
    /\d/.test(password),
    /[^A-Za-z0-9]/.test(password),
  ].filter(Boolean).length;

  // 8+ karakter sudah "sedang" (batang separuh seperti mockup);
  // panjang dan variasi menaikkannya, pendek mentok di "lemah".
  let score = password.length >= 8 ? 2 : 1;
  if (password.length >= 12) score += 1;
  if (classes >= 3) score += 1;
  if (password.length < 8) score = 1;
  score = Math.min(score, 4);

  const label =
    score <= 1 ? "lemah" : score === 2 ? "sedang" : score === 3 ? "cukup kuat" : "kuat";
  let hint: string;
  if (password.length < 8) {
    hint = "Minimal 8 karakter.";
  } else if (!/\d/.test(password) && !/[^A-Za-z0-9]/.test(password)) {
    hint = "Tambahkan angka atau simbol.";
  } else if (classes < 3) {
    hint = "Campur huruf besar, angka, atau simbol.";
  } else if (password.length < 12) {
    hint = "Lebih panjang lebih aman.";
  } else {
    hint = "Sudah bagus.";
  }
  return { score, label, hint };
}

/** Waktu relatif Bahasa Indonesia: "baru saja", "1 jam lalu", "8 hari lalu". */
export function relativeTimeId(createdAtMs: number, nowMs: number = Date.now()): string {
  const diffSec = Math.floor((nowMs - createdAtMs) / 1000);
  if (diffSec < 60) return "baru saja";
  const minutes = Math.floor(diffSec / 60);
  if (minutes < 60) return `${minutes} menit lalu`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} jam lalu`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} hari lalu`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months} bulan lalu`;
  const years = Math.floor(days / 365);
  return `${years} tahun lalu`;
}

/**
 * Kategori pil filter Log Aktivitas -> nilai aksi nyata di activity_logs.
 * "Semua" tidak ada di sini (artinya tanpa filter aksi).
 */
export const LOG_CATEGORIES: Record<string, { label: string; actions: string[] }> = {
  masuk: { label: "Masuk", actions: ["login"] },
  keluar: { label: "Keluar", actions: ["logout"] },
  reset: { label: "Reset password", actions: ["reset_password_user"] },
  jurnal: { label: "Jurnal", actions: ["buat_jurnal", "simpan_jurnal"] },
  absensi: { label: "Absensi", actions: ["simpan_absensi", "hapus_absensi"] },
  nilai: {
    label: "Nilai",
    actions: ["buat_rencana_nilai", "hapus_rencana_nilai", "simpan_nilai"],
  },
};

export function logCategoryActions(category: string): string[] | null {
  return LOG_CATEGORIES[category]?.actions ?? null;
}

/**
 * Rentang waktu filter log. Default mockup: 30 hari terakhir.
 * Nilai tak dikenal jatuh ke default 30; "all" = semua waktu (null).
 */
export function parseLogRangeDays(range: string | undefined): number | null {
  if (range === undefined || range === "") return 30;
  if (range === "all") return null;
  if (range === "7" || range === "30" || range === "90") return Number(range);
  return 30;
}

/** Judul tampilan aksi log; nilai aksi di DB tidak berubah. */
export const LOG_ACTION_TITLES: Record<string, string> = {
  login: "Masuk ke aplikasi",
  login_gagal: "Gagal masuk",
  logout: "Keluar dari aplikasi",
};

export function logActionTitle(action: string, fallbackLabel: string): string {
  return LOG_ACTION_TITLES[action] ?? fallbackLabel;
}

/**
 * Baris kedua daftar log: detail bila bermakna, kalau detail hanya
 * mengulang judul (mis. logout "Keluar dari aplikasi") tampilkan nama
 * aktor seperti mockup. Nama aktor ditempel di depan detail bila detail
 * belum menyebutnya, supaya tetap tahu siapa yang beraksi.
 */
export function logSecondaryLine(input: {
  title: string;
  detail: string;
  userName: string;
}): string {
  const detail = input.detail.trim();
  if (!detail || detail.toLowerCase() === input.title.toLowerCase()) {
    return input.userName;
  }
  if (detail.toLowerCase().includes(input.userName.toLowerCase())) {
    return detail;
  }
  return `${input.userName} · ${detail}`;
}
