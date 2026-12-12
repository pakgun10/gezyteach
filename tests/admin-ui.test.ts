import { describe, expect, test } from "bun:test";
import {
  formatNumberId,
  isSeedAccountEmail,
  logActionTitle,
  logCategoryActions,
  logSecondaryLine,
  parseLogRangeDays,
  passwordStrength,
  relativeTimeId,
} from "../src/utils/admin-ui";
import { escapeCsvValue, toCsv } from "../src/utils/csv";

describe("formatNumberId", () => {
  test("pemisah ribuan titik", () => {
    expect(formatNumberId(0)).toBe("0");
    expect(formatNumberId(233)).toBe("233");
    expect(formatNumberId(8490)).toBe("8.490");
    expect(formatNumberId(7046)).toBe("7.046");
    expect(formatNumberId(1234567)).toBe("1.234.567");
  });
});

describe("isSeedAccountEmail (badge Akun bawaan)", () => {
  test("email seed local dan live dikenali", () => {
    expect(isSeedAccountEmail("guru@gezyteach.local")).toBe(true);
    expect(isSeedAccountEmail("guru@gezyteach.web.id")).toBe(true);
    expect(isSeedAccountEmail("  Guru@GezyTeach.Web.Id ")).toBe(true);
  });
  test("email guru lain tidak ikut terlabeli", () => {
    expect(isSeedAccountEmail("khafit@gezyteach.web.id")).toBe(false);
    expect(isSeedAccountEmail("guru@gmail.com")).toBe(false);
    expect(isSeedAccountEmail("guru@gezyteach.web.id.evil.com")).toBe(false);
    expect(isSeedAccountEmail("xguru@gezyteach.local")).toBe(false);
  });
});

describe("passwordStrength", () => {
  test("kosong dan pendek tidak pernah kuat", () => {
    expect(passwordStrength("").score).toBe(0);
    expect(passwordStrength("abc").label).toBe("lemah");
    expect(passwordStrength("Abcdef1!").score).toBeLessThanOrEqual(3);
  });
  test("sedang: 8+ huruf saja, saran angka/simbol (seperti mockup)", () => {
    const s = passwordStrength("abcdefgh");
    expect(s.label).toBe("sedang");
    expect(s.hint).toBe("Tambahkan angka atau simbol.");
  });
  test("kuat: panjang dan bervariasi", () => {
    const s = passwordStrength("Matematika2026!");
    expect(s.score).toBe(4);
    expect(s.label).toBe("kuat");
  });
});

describe("relativeTimeId", () => {
  const now = 1_800_000_000_000;
  test("satuan menit/jam/hari/bulan/tahun", () => {
    expect(relativeTimeId(now - 10_000, now)).toBe("baru saja");
    expect(relativeTimeId(now - 5 * 60_000, now)).toBe("5 menit lalu");
    expect(relativeTimeId(now - 3_600_000, now)).toBe("1 jam lalu");
    expect(relativeTimeId(now - 8 * 86_400_000, now)).toBe("8 hari lalu");
    expect(relativeTimeId(now - 65 * 86_400_000, now)).toBe("2 bulan lalu");
    expect(relativeTimeId(now - 800 * 86_400_000, now)).toBe("2 tahun lalu");
  });
});

describe("kategori dan rentang log", () => {
  test("pemetaan kategori ke aksi nyata", () => {
    expect(logCategoryActions("masuk")).toEqual(["login"]);
    expect(logCategoryActions("keluar")).toEqual(["logout"]);
    expect(logCategoryActions("reset")).toEqual(["reset_password_user"]);
    expect(logCategoryActions("jurnal")).toEqual([
      "buat_jurnal",
      "simpan_jurnal",
    ]);
    expect(logCategoryActions("absensi")).toEqual([
      "simpan_absensi",
      "hapus_absensi",
    ]);
    expect(logCategoryActions("nilai")).toEqual([
      "buat_rencana_nilai",
      "hapus_rencana_nilai",
      "simpan_nilai",
    ]);
    expect(logCategoryActions("")).toBeNull();
    expect(logCategoryActions("ngawur")).toBeNull();
  });
  test("rentang default 30 hari, all = tanpa batas", () => {
    expect(parseLogRangeDays(undefined)).toBe(30);
    expect(parseLogRangeDays("")).toBe(30);
    expect(parseLogRangeDays("7")).toBe(7);
    expect(parseLogRangeDays("90")).toBe(90);
    expect(parseLogRangeDays("all")).toBeNull();
    expect(parseLogRangeDays("365")).toBe(30);
  });
});

describe("judul dan baris kedua log", () => {
  test("login/logout judul mockup, aksi lain pakai label lama", () => {
    expect(logActionTitle("login", "Masuk")).toBe("Masuk ke aplikasi");
    expect(logActionTitle("logout", "Keluar")).toBe("Keluar dari aplikasi");
    expect(logActionTitle("simpan_nilai", "Simpan nilai")).toBe("Simpan nilai");
  });
  test("detail tidak dobel judul dan aktor tetap terbaca", () => {
    expect(
      logSecondaryLine({
        title: "Keluar dari aplikasi",
        detail: "Keluar dari aplikasi",
        userName: "GUNANTO",
      }),
    ).toBe("GUNANTO");
    expect(
      logSecondaryLine({
        title: "Reset password pengguna",
        detail: "Mereset password pengguna GUNANTO",
        userName: "GUNANTO",
      }),
    ).toBe("Mereset password pengguna GUNANTO");
    expect(
      logSecondaryLine({
        title: "Simpan nilai",
        detail: "Kelas 7.1 Matematika",
        userName: "GUNANTO",
      }),
    ).toBe("GUNANTO · Kelas 7.1 Matematika");
  });
});

describe("CSV aman", () => {
  test("kutip, koma, baris baru di-escape", () => {
    expect(escapeCsvValue('a,"b"')).toBe('"a,""b"""');
    expect(escapeCsvValue("baris1\nbaris2")).toBe('"baris1\nbaris2"');
    expect(escapeCsvValue("biasa")).toBe("biasa");
  });
  test("formula injection dinetralkan, angka negatif tetap angka", () => {
    expect(escapeCsvValue("=SUM(A1:A2)")).toBe("'=SUM(A1:A2)");
    expect(escapeCsvValue("+2+2")).toBe("'+2+2");
    expect(escapeCsvValue("-2+2")).toBe("'-2+2");
    expect(escapeCsvValue("@cmd")).toBe("'@cmd");
    expect(escapeCsvValue("\t=cmd")).toBe("'\t=cmd");
    expect(escapeCsvValue(-5)).toBe("-5");
  });
  test("toCsv menggabungkan header dan baris CRLF", () => {
    expect(toCsv(["Nama", "Detail"], [["=jahat", "a,b"]])).toBe(
      "Nama,Detail\r\n'=jahat,\"a,b\"",
    );
  });
});
