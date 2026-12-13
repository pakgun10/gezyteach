import type { FC } from "hono/jsx";
import {
  getDisplayFooterText,
  getDisplaySchoolName,
} from "../services/school-name.service";
import { APP_VERSION } from "../version";

/**
 * Footer layar bersama (Layout guru/login, sidebar, StudentLayout)
 * supaya semua permukaan selalu sama:
 *   baris 1: teks footer pusat GezyLogin (cache lokal; bawaan
 *            "© 2026 GezyTech App · Dikembangkan oleh PakGun" bila
 *            belum pernah berhasil diambil)
 *   baris 2: nama sekolah pusat · Versi <versi aplikasi GezyTeach>
 * Versi selalu APP_VERSION aplikasi ini, bukan dari pusat. Mode
 * cetak/kop laporan tidak memakai komponen ini.
 */
export const SiteFooter: FC<{ class?: string }> = ({ class: className }) => (
  <footer class={className ?? "gt-site-footer"}>
    <span class="block">{getDisplayFooterText()}</span>
    <span class="block">
      {getDisplaySchoolName()} · Versi {APP_VERSION}
    </span>
  </footer>
);
