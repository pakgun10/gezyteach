# Login SSO GezyTeach lewat GezyLogin

GezyTeach bisa dimasuki dengan satu akun GezyLogin yang sama dengan
GezyCBT dan aplikasi Gezy lain (OAuth2 Authorization Code + PKCE S256).
Login lama lewat email + password **tetap jalan** sebagai cadangan —
SSO hanya jalan pintas di halaman `/login`.

- **GezyLogin (IdP):** `https://sso.pakgun.web.id` (live 1.22.0)
- **Klien di GezyLogin:** `client_id=gezyteach`, tipe **public**
  (tanpa `client_secret`), PKCE S256 wajib
- **redirect_uri terdaftar:** `https://teach.pakgun.web.id/auth/callback`
  (harus sama persis — beda satu huruf pun ditolak 400)
- **Peran yang diizinkan GezyLogin:** `guru`, `admin`, `superadmin`.
  Murid **tidak** boleh masuk Teach dan akan ditolak 403 di GezyLogin.
- **Status:** `sso_ready` masih `0` di GezyLogin sampai uji live lolos.

## Alur

```
Portal GezyLogin --klik kartu--> GET /api/v1/auth/sso/start?audience=staff
  (buat state + PKCE verifier/challenge S256, simpan di tabel sso_states)
  --> GET https://sso.pakgun.web.id/oauth/authorize?...&code_challenge_method=S256
  --> login GezyLogin (bila belum) --> halaman persetujuan "Masuk ke GezyTeach?"
  --> GET /auth/callback?code=...&state=...
  (verifikasi state, tukar code di POST /oauth/token dengan code_verifier,
   panggil GET /oauth/userinfo, cocokkan pengguna, buat sesi Teach)
  --> redirect /app (dashboard)
```

## Konfigurasi (VPS Teach)

Di file env Teach (pola CBT: `/etc/gezycbt/gezycbt.env`), isi:

```env
GEZYLOGIN_BASE_URL=https://sso.pakgun.web.id
GEZYLOGIN_CLIENT_ID=gezyteach
GEZYTEACH_PUBLIC_URL=https://teach.pakgun.web.id
```

`GEZYLOGIN_BASE_URL` **jangan** diisi `https://login.pakgun.web.id` —
host itu sudah tidak ada DNS-nya dan tidak dipakai lagi; browser akan
menjawab "Server Not Found" seperti yang terjadi pada GezyCBT
11 Des 2026 sebelum diperbaiki. Tidak ada secret yang perlu diisi:
klien public tidak memakai `client_secret`.

**Pengecualian — klien confidential (pilot sync Directory, 12 Des
2026):** bila Teach dijadikan klien `confidential` di Panel Admin
GezyLogin agar bisa memakai Directory API, isi juga
`GEZYLOGIN_CLIENT_SECRET` di env Teach (secret dibuat di Panel Admin
→ Klien Aplikasi → GezyTeach → rotasi client_secret; lihat
`docs/sinkronisasi-directory.md`). Secret itu dipakai di dua tempat:
token `client_credentials` untuk sync, dan penukaran authorization
code SSO — klien confidential wajib mengirim secret di grant itu.
Bila jenis klien diubah tanpa mengisi secret ini, login SSO gagal
`invalid_client`.

Lalu restart service Teach supaya env baru terbaca.

## Pemetaan pengguna & peran

- **Pengguna** dicocokkan lewat **NIP**: `username` di userinfo
  GezyLogin untuk guru adalah NIP, sama dengan kolom `users.nip` di
  Teach. Bila tidak ketemu lewat NIP, dicoba lewat email bila userinfo
  menyediakannya (userinfo GezyLogin 1.22.0 tidak menyertakan email,
  jadi NIP adalah kunci utamanya).
- **Pembuatan akun otomatis (JIT provisioning, 12 Des 2026):** bila
  NIP belum ada di Teach, akun Teach **dibuat otomatis** dari data
  GezyLogin saat login SSO pertama — nama dari GezyLogin, peran dari
  pemetaan peran GezyLogin. Guru tidak harus didaftarkan dulu di
  Teach. Akun yang dibuat otomatis **tidak bisa masuk lewat form
  email + kata sandi** (kata sandinya hash acak yang tidak bisa
  ditebak) sampai admin menetapkan kata sandi untuknya. Emailnya
  memakai penanda `<nip>@sso.gezyteach.invalid` bila userinfo tidak
  menyertakan email — admin wajib menggantinya dengan email asli
  bila Teach perlu mengirim email ke guru itu. Data khas Teach
  (mata pelajaran, kelas yang diajar) tetap harus diisi admin
  sesudahnya; SSO tidak bisa mengarang data itu.
- **Peran:** `superadmin`/`admin` GezyLogin → `admin` Teach;
  `guru` → `guru`; peran lain → ditolak. Peran Teach mengikuti
  GezyLogin saat login SSO (diperbarui bila berubah).
- **Nama/email lokal tidak ditimpa** dari userinfo: userinfo tidak
  menyertakan email, dan nama di Teach adalah data lokal yang dipakai
  di jurnal/absensi/nilai — menimpanya bisa merusak data.
- Login SSO dicatat di Log Aktivitas (`login`, detail "Masuk lewat
  GezyLogin (SSO)"), seperti login biasa.

## Cara uji

Tes otomatis (tanpa menyentuh live):

```bash
bun test
```

Tes memakai IdP **tiruan** (mock) yang meniru endpoint GezyLogin
1.22.0 (`authorize`/`token`/`userinfo`, termasuk penegakan PKCE S256
dan `aud`), jadi tidak ada akun sungguhan yang dipakai dan tidak ada
yang berubah di live.

Uji live (setelah deploy):

1. Login di `https://sso.pakgun.web.id`, klik kartu GezyTeach.
2. Harus muncul halaman "Masuk ke GezyTeach?", klik "Izinkan & Masuk".
3. Masuk ke dashboard Teach tanpa login lagi.
4. Uji dengan akun guru dan akun admin/superadmin; uji juga akun yang
   NIP-nya belum ada di Teach (akun Teach harus dibuat otomatis dan
   langsung masuk; periksa di daftar pengguna Teach: nama dan peran
   sesuai GezyLogin, emailnya penanda `@sso.gezyteach.invalid`).

## Mengaktifkan di Panel Admin GezyLogin

Hanya **setelah** uji live lolos, superadmin mengisi di Panel Admin →
Klien Aplikasi → GezyTeach:

- `sso_start_url`: `https://teach.pakgun.web.id/api/v1/auth/sso/start`
- `sso_ready`: `1`

Kartu GezyTeach di Portal berubah dari "Login lama" menjadi "SSO".
Jangan ubah `sso_ready` sebelum uji lolos — kartu yang menaut ke
`sso_start_url` padahal endpointnya belum jalan akan membuat pengguna
mentok di halaman error.

## File terkait

- `src/services/sso.service.ts` — PKCE, simpan/ambil state, tukar
  code, userinfo, pemetaan NIP & peran (fungsi murni + DB)
- `src/routes/sso.tsx` — `GET /api/v1/auth/sso/start`,
  `GET /auth/callback`
- `src/routes/auth.tsx` — tombol "Masuk dengan GezyLogin" di halaman
  login (login lama tetap ada di bawahnya)
- `src/db/schema.ts` + `src/db/migrations/0010_sso_states.sql` —
  tabel `sso_states` (state sekali pakai, 10 menit)
- `tests/sso.test.ts` — unit test PKCE/state/peran + end-to-end
  dengan IdP tiruan
- `.env.example` — contoh env SSO

Panduan integrasi lengkap dari sisi GezyLogin ada di repo gezysso:
`docs/integrasi-klien.md`.

## Pengalih aplikasi di header (1.1.0)

Tombol grid **Aplikasi** di header (topbar HP, sidebar desktop, header
portal siswa) membuka panel berisi aplikasi Gezy yang boleh dipakai
pengguna ini. Daftar diambil server dari
`GET /api/directory/users/:sub/apps` di GezyLogin dengan token
`client_credentials` scope `directory:read` — pola yang sama dengan
sinkronisasi Directory, secret dari env `GEZYLOGIN_CLIENT_SECRET`
(klien harus confidential). `sub` guru dari `users.directory_user_id`
(diisi sync, atau dari klaim `sub` saat login SSO), `sub` siswa dari
`students.directory_student_id`. Browser hanya menerima daftar lewat
`GET /api/app-switcher`; secret/token tidak pernah ke browser. Gagal
atau pengguna lokal tanpa `sub` → panel hanya berisi tautan Portal
`https://sso.pakgun.web.id/portal`. GezyTeach sendiri ditandai
"Di sini" dan tidak bisa diklik.
