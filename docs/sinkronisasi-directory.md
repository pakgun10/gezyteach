# Sinkronisasi Data Master Directory GezyLogin → GezyTeach

Pilot Fase 1 (12 Des 2026). Satu arah, pusat menang, hanya untuk data
master. Fondasi dan pemetaan lengkap ada di laporan audit
`~/workspace/gezysso-audit-sinkronisasi.md` (§4 pemetaan, §5 identitas
login, §8 urutan). Dokumen ini adalah **kontrak pilot** — keputusan
yang diambil di sini yang berlaku, bukan tebakan saat membangun.

## Yang disinkronkan

| Data pusat | Tujuan di Teach | Kunci pencocokan |
|---|---|---|
| Periode aktif | `school_profiles` (tahun ajaran + semester default) | — (satu periode aktif) |
| Mapel | tabel `subjects` (baru) | `directory_subject_id`, cadangan `code` |
| Kelas | `classes` | `directory_class_id`, cadangan `code` |
| Guru | `users` | `directory_user_id`, cadangan NIP, lalu email |
| Siswa + enrolmen | `students` | `directory_student_id`, cadangan (kelas, NIS), lalu awalan NIS format lama |
| Penugasan guru | `directory_teacher_assignments` (baru) | `directory_assignment_id` |

## Keputusan pemetaan (kontrak)

1. **Semester:** `Ganjil` → `"1"`, `Genap` → `"2"` (`semesterToTeach`).
2. **Mapel:** kode Directory disimpan di `subjects.code` + nama pusat di
   `subjects.name`. Nama pendek Teach untuk pencocokan jadwal ada di
   `SUBJECT_CODE_TO_TEACH_NAME` (MTK → "Matematika", ENG → "Bahasa
   Inggris", INA → "Bahasa Indonesia", dst. — 17 kode, lihat
   `src/services/directory-sync.service.ts`).
3. **Penugasan bukan jadwal.** Directory tidak punya hari/jam/ruang,
   jadi penugasan disimpan di `directory_teacher_assignments` sebagai
   "benih jadwal". `schedules` tidak ditulis sync sama sekali.
4. **Wali/mentor dilewati.** Live `mentor_assignments = 0` dan Teach
   tidak punya kolom wali. Bila wali mau disinkronkan, butuh kolom baru
   + keputusan terpisah.
5. **Kelas lokal yang tidak ada di pusat tidak dihapus.** Menghapus
   kelas akan menghapus berantai siswa/jadwal/jurnal/nilai/absensi.
   Kelas seperti itu dibiarkan dan dilaporkan sebagai "dilewati".
6. **Kelas arsip (`ARCHIVED`) tetap disinkronkan** sebagai baris dengan
   `status='ARCHIVED'`; tidak disembunyikan otomatis — admin yang
   memutuskan.
7. **Pengguna nonaktif di pusat:** tidak dibuat baru; bila sudah ada di
   Teach, `directory_status` diubah jadi `'nonaktif'` dan login
   (email + kata sandi maupun SSO) ditolak.
8. **Email:** dinormalisasi (trim + huruf kecil) di kedua sisi, saat
   sync maupun saat login. Email berubah di pusat → perbarui baris yang
   NIP-nya cocok, jangan buat akun baru. Email ganda (dua pengguna
   berbeda) → baris ditolak dan dilaporkan, bukan ditebak.
9. **Akun baru dari sync** memakai hash kata sandi acak (seperti JIT):
   tidak bisa login pakai email + kata sandi sampai admin menetapkan
   kata sandi. Email penanda bila pusat tidak memberi email:
   `<nip>@sso.gezyteach.invalid`.
10. **Siswa baru** dibuat tanpa PIN dan tanpa `login_id` — guru
    mengaktifkan PIN seperti alur manual hari ini. Enrolmen yang sudah
    ditutup (`left_at` terisi) membuat siswa `active = false`.
11. **Yang tidak pernah disentuh sync:** `journals`,
    `assessment_plans`, `scores`, `attendance`, `anecdotal_*`,
    `resources`, `students.pin_hash`/`login_id`,
    `users.password_hash`, `sessions`, `sso_states`. Sync hanya menulis
    tabel master + `sync_runs`.
12. **Format NIS lama "NISN/NIS-lokal".** NIS siswa lama di Teach bisa
    berformat `0125774157/10127` (NISN + "/" + NIS lokal), sedangkan
    pusat mengirim NISN saja (`0125774157`). Pencocokan siswa karena
    itu punya langkah cadangan: siswa lokal di kelas yang sama yang
    NIS-nya berawalan `<nis-pusat>/` dan belum terhubung ke pusat
    dikenali sebagai siswa yang sama, lalu NIS-nya dinormalkan ke
    format pusat. Hanya bila tepat satu kandidat; bila ambigu,
    dilaporkan sebagai gagal, tidak ditebak dan tidak dibuatkan baris
    ganda. (Sync sungguhan pertama sebelum aturan ini ada menghasilkan
    226 siswa ganda — lihat "Penggabungan siswa ganda" di bawah.)

## Cara kerja

```
Admin Teach (Panel Admin -> Sinkronisasi, atau POST /api/v1/admin/sync)
  -> Teach minta token client_credentials ke GezyLogin
     (scope directory:read, 15 menit)
  -> Tarik berurutan: periode aktif -> mapel -> kelas -> guru
     (+ profil /users/:sub per guru) -> siswa per kelas
     (+ profil /users/:sub per siswa) -> enrolmen -> penugasan
  -> Upsert idempotent per kunci di atas; laporkan
     dibuat/diperbarui/dilewati/gagal per entitas + daftar error
  -> Simpan ke sync_runs; tampilkan di /app/admin/sync
```

- **Sync penuh berjalan di latar belakang.** Tombol di
  `/app/admin/sync` dan `POST /api/v1/admin/sync` hanya *memulai*
  sync lalu langsung kembali; prosesnya berjalan async dan hasil
  akhirnya tercatat di `sync_runs` (riwayat di halaman yang sama,
  halaman memuat ulang otomatis selama sync berjalan). API membalas
  **202** `{ run_id, status: "berjalan" }`; hasil akhir dibaca lewat
  `GET /api/v1/admin/sync/runs`. Ini perbaikan 502 pertama: dulu
  request menunggu sync selesai, koneksinya diputus server Bun
  (tanpa `idleTimeout`, bawaan ~10 detik; kini 120 detik di
  `src/index.ts`) dan browser menerima Cloudflare 502 padahal
  sync-nya berhasil.
- **Tidak bisa dobel.** Selama ada run berstatus `berjalan`, tombol
  dikunci dan POST berikutnya tidak memulai run baru (API membalas
  202 dengan `run_id` yang sedang berjalan +
  `already_running: true`). Run yang macet lebih dari 15 menit
  (mis. aplikasi restart di tengah sync) ditandai `gagal` saat
  halaman sync / daftar run dibuka, supaya tombol tidak terkunci
  selamanya.
- **Dry-run tetap sinkron** (`dry_run=1` / centang "Simulasi saja"):
  menghitung semua langkah di atas tanpa menulis apa pun ke database —
  termasuk tidak menulis baris `sync_runs` — dan hasilnya langsung
  tampil. API dry-run membalas 200 dengan laporan lengkap.
- **Batas waktu per panggilan Directory: 15 detik**
  (`AbortSignal.timeout`, bisa diatur lewat env
  `GEZYLOGIN_FETCH_TIMEOUT_MS`). Satu profil guru/siswa atau daftar
  siswa satu kelas yang menggantung/gagal tidak menggagalkan seluruh
  sync: dicatat sebagai error per entitas di laporan, data lain tetap
  jalan, dan jenis kelamin lokal dipertahankan bila profil siswa
  gagal diambil.
- **Idempotent:** sync kedua dengan data yang sama menghasilkan 0
  dibuat / 0 diperbarui (semuanya "dilewati").
- **Token habis / secret salah:** sync gagal di langkah token dengan
  pesan jelas (bukan 401 misterius), dan tidak ada data yang ditulis.
- **Biaya request:** sync penuh mengambil profil per guru dan per
  siswa (Directory tidak punya endpoint daftar-pengguna batch).
  Untuk 786 murid ini berarti ratusan request; jalankan di luar jam
  sibuk. Umpan inkremental `/changes` belum dipakai pilot ini —
  menyusul setelah pilot lolos.

## Menjadikan Teach klien confidential (provisioning, live)

Urutan ini dilakukan di **Panel Admin GezyLogin** dan **env VPS Teach**.
Tidak ada secret yang ditulis di repo — secret hanya ada di dua tempat:
database GezyLogin (sebagai hash SHA-256) dan env VPS Teach.

1. Di Panel Admin GezyLogin → **Klien Aplikasi → GezyTeach → ubah
   jenis klien menjadi `confidential`** (simpan). `directory_write`
   tetap **mati** — Teach hanya menarik, tidak menulis master.
2. Di halaman klien yang sama, **rotasi client_secret**. Secret mentah
   hanya ditampilkan **sekali** di layar itu — salin segera. Yang
   tersimpan di GezyLogin hanya hash-nya.
3. Di VPS Teach, isi env (mis. `/etc/gezyteach/gezyteach.env` atau file
   env yang dipakai PM2):
   ```env
   GEZYLOGIN_CLIENT_SECRET=<secret hasil rotasi>
   ```
   Lalu restart PM2 Teach (`pm2 restart gezyteach`).
4. **Dampak ke SSO:** klien confidential wajib mengirim `client_secret`
   pada penukaran authorization code. Teach sudah melakukannya otomatis
   bila `GEZYLOGIN_CLIENT_SECRET` terisi (lihat
   `src/services/sso.service.ts`). Bila secret salah / belum terisi
   setelah jenis klien diubah, **login SSO akan gagal**
   `invalid_client` — jadi lakukan langkah 2–3 segera setelah langkah 1,
   dan uji login SSO setelahnya.
5. Uji: buka `/app/admin/sync` di Teach — status kredensial harus
   "terkonfigurasi" — lalu jalankan **simulasi dulu**, periksa
   laporannya, baru jalankan sync penuh.

## Deploy pilot (live)

1. Commit + push perubahan ini, deploy ke VPS Teach seperti biasa.
2. Jalankan migrasi: `bun run db:migrate` (migrasi
   `0011_directory_sync.sql`).
3. Lakukan provisioning confidential di atas (langkah 1–3).
4. Simulasi dulu dari `/app/admin/sync`, periksa jumlahnya
   (bandingkan: 24 kelas, 17 mapel, 786 murid, 276 penugasan).
5. Jalankan sync penuh. Periksa: jurnal/nilai/absensi tidak berubah
   (bandingkan jumlah sebelum–sesudah), guru baru bisa login SSO,
   penugasan muncul di tabel `directory_teacher_assignments`.
6. Baru setelah itu, bila mau, aktifkan pemicu dari Panel Admin
   GezyLogin (di luar lingkup pilot ini — butuh endpoint pemicu +
   pencatatan di sisi GezyLogin).

## Penggabungan siswa ganda

Sync sungguhan pertama (12 Des 2026) membuat 226 siswa ganda karena
format NIS lama `NISN/NIS-lokal` belum dikenali (keputusan 12):
baris lama memegang riwayat nilai/absensi, baris baru dari sync
memegang `directory_student_id` dan kosong. Total siswa menjadi
1.012, seharusnya 786.

Bersihkan dengan skrip (di VPS Teach, dari folder repo):

```bash
# 1. Simulasi dulu — laporan saja, tidak menulis:
bun run scripts/merge-student-duplicates.ts

# 2. Periksa laporannya (pasangan, dilewati + alasan, tanpa pasangan),
#    lalu jalankan sungguhan:
bun run scripts/merge-student-duplicates.ts --apply
```

Skrip memasangkan baris lama dan baru di kelas yang sama lewat
awalan NIS, memindahkan `directory_student_id` ke baris lama,
menormalkan NIS-nya, menyamakan nama/jenis kelamin/aktif dari pusat,
lalu menghapus baris baru — `login_id` dan PIN baris lama tidak
disentuh, riwayat tetap di baris lama. Sebelum `--apply` menulis,
skrip membuat cadangan file DB (`<db>.bak-merge-<timestamp>`) dan
mencetak lokasinya. Pasangan ambigu, siswa lama tanpa pasangan, dan
baris baru yang ternyata berriwayat dilewati dan dilaporkan, tidak
dipaksa. Skrip idempotent: jalan kedua tidak menggabungkan apa pun
lagi. Sesudahnya jalankan sync sekali lagi untuk memastikan laporan
siswa semuanya "dilewati".

## Batasan pilot yang masih ada

- Wali/mentor tidak disinkronkan (lihat keputusan 4).
- Tidak ada sync inkremental `/changes` — selalu sync penuh.
- Guru tanpa penugasan di periode aktif tidak tersinkron (endpoint
  `/teachers` hanya mengembalikan guru yang punya penugasan).
- Sync penuh berjalan di latar belakang (tombol terkunci selama
  berjalan; run macet >15 menit ditandai gagal). Panggilan Directory
  diambil paralel, batas 10. Dry-run masih sinkron di request admin —
  untuk data sebesar sekarang selesai dalam hitungan detik.
- Tidak ada penjadwalan otomatis — sync hanya jalan saat admin
  menekannya (webhook pemicu menyusul, Fase 2).
- `user_app_access` (tabel pemetaan pusat) belum dipakai sync —
  pemetaan dicatat di kolom `directory_*_id` lokal Teach.
