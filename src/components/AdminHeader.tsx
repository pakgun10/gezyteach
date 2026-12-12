import type { FC } from "hono/jsx";

/**
 * Kerangka kepala halaman Administrasi seperti mockup Pak Gun:
 * breadcrumb kecil "Administrasi › <Nama>", judul besar, subjudul,
 * dan aksi utama di kanan atas bila ada.
 */
export const AdminHeader: FC<{
  title: string;
  subtitle: string;
  action?: any;
}> = ({ title, subtitle, action }) => (
  <div class="mb-5 flex flex-wrap items-start justify-between gap-3">
    <div class="min-w-0">
      <nav aria-label="Breadcrumb" class="gt-muted text-[13px]">
        <a href="/app/admin" class="hover:underline">
          Administrasi
        </a>
        <span aria-hidden="true"> › </span>
        <span aria-current="page">{title}</span>
      </nav>
      <h1 class="mt-1 text-[28px] font-bold leading-tight tracking-tight">
        {title}
      </h1>
      <p class="gt-muted mt-0.5 text-sm">{subtitle}</p>
    </div>
    {action ? <div class="shrink-0 pt-5">{action}</div> : null}
  </div>
);
