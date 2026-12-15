/**
 * Versi aplikasi GezyTeach — satu sumber kebenaran untuk footer dan
 * package.json (tes memastikan keduanya sama).
 *
 * GezyTeach sebelumnya tidak punya nomor versi (package.json dan footer
 * kosong); rilis live tanpa nomor itu dianggap 1.0.0. Pengalih aplikasi
 * adalah 1.1.0; nama sekolah pusat GezyLogin di header/sidebar/footer
 * 1.2.0; teks footer pusat GezyLogin baris pertama semua footer 1.3.0;
 * tombol mata lihat/sembunyikan semua field kata sandi/PIN 1.3.1;
 * sinkronisasi otomatis data master GezyLogin (ketukan + berkala +
 * paksa harian, gerbang awal manual, saklar Otomatis/Manual) 1.4.0.
 * Aturan: patch = perbaikan tanpa fitur baru, minor = fitur baru /
 * perubahan perilaku terlihat pengguna, mayor = pemutus kompatibilitas.
 */
export const APP_VERSION = "1.4.0";

/**
 * Versi aset statis (CSS). Naikkan setiap kali style.css berubah agar
 * cache CDN/browser tidak menampilkan stylesheet lama setelah deploy.
 * Dipakai Layout (guru) dan StudentLayout (siswa) supaya tidak beda.
 */
export const STATIC_ASSET_VERSION = "20261215-1";
