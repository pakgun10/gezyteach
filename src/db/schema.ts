import { relations, sql } from "drizzle-orm";
import {
  integer,
  index,
  real,
  sqliteTable,
  text,
  unique,
} from "drizzle-orm/sqlite-core";

const timestamps = {
  createdAt: integer("created_at")
    .notNull()
    .default(sql`(unixepoch('now') * 1000)`),
  updatedAt: integer("updated_at")
    .notNull()
    .default(sql`(unixepoch('now') * 1000)`),
};

/** Guru/pengguna aplikasi. Role "admin" bisa mengelola user lain.
 * `directoryUserId` / `directoryStatus` diisi oleh sinkronisasi
 * Directory (pilot Fase 1, 12 Des 2026) — lihat
 * docs/sinkronisasi-directory.md. `directoryStatus='nonaktif'` berarti
 * pengguna dinonaktifkan di pusat dan ditolak login di Teach. */
export const users = sqliteTable("users", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  nip: text("nip"),
  passwordHash: text("password_hash").notNull(),
  role: text("role", { enum: ["admin", "guru"] })
    .notNull()
    .default("guru"),
  /** Id pengguna di GezyLogin (Directory). NULL = belum dipetakan sync. */
  directoryUserId: integer("directory_user_id"),
  /** Status pengguna di pusat: 'aktif' | 'nonaktif'. */
  directoryStatus: text("directory_status").notNull().default("aktif"),
  ...timestamps,
});

/**
 * Log aktivitas guru & admin (bukan siswa).
 * `userName`/`userRole` adalah snapshot saat kejadian, supaya baris log tetap
 * terbaca meski akunnya diubah/dihapus nanti (`userId` jadi null saat hapus).
 * TIDAK PERNAH menyimpan kata sandi, PIN, token, atau isi kredensial lain.
 * Pencatatan bersifat anti-gagal di service-nya: gagal mencatat tidak boleh
 * menggagalkan aksi utama pengguna.
 */
export const activityLogs = sqliteTable(
  "activity_logs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    userName: text("user_name").notNull(),
    userRole: text("user_role"),
    action: text("action").notNull(),
    detail: text("detail").notNull(),
    createdAt: integer("created_at")
      .notNull()
      .default(sql`(unixepoch('now') * 1000)`),
  },
  (table) => [index("activity_logs_created_idx").on(table.createdAt)],
);

/** Identitas sekolah dan default metadata laporan, satu profil per instalasi. */
export const schoolProfiles = sqliteTable("school_profiles", {
  id: integer("id").primaryKey(),
  /** Nama sekolah kop dokumen cetak resmi, diatur admin di Data Sekolah. */
  schoolName: text("school_name"),
  /**
   * Cache nama sekolah pusat GezyLogin (GET /api/directory/school)
   * untuk tampilan layar header/sidebar/footer/login. Terpisah dari
   * schoolName supaya kop cetak tidak berubah sumbernya — lihat
   * services/school-name.service.ts.
   */
  centralSchoolName: text("central_school_name"),
  /**
   * Cache teks footer pusat GezyLogin (footer_text dari
   * GET /api/directory/school, migrasi aditif 0013) untuk baris
   * pertama footer layar. Bawaan bila belum pernah diambil:
   * "© 2026 GezyTech App · Dikembangkan oleh PakGun" — lihat
   * services/school-name.service.ts.
   */
  centralFooterText: text("central_footer_text"),
  /** Waktu terakhir identitas pusat (nama/footer) diambil (epoch ms). */
  centralSchoolNameFetchedAt: integer("central_school_name_fetched_at"),
  address: text("address"),
  city: text("city"),
  principalName: text("principal_name"),
  principalNip: text("principal_nip"),
  defaultAcademicYear: text("default_academic_year"),
  defaultSemester: text("default_semester", { enum: ["1", "2"] })
    .notNull()
    .default("1"),
  ...timestamps,
});

/** Sesi login (cookie session token -> user). */
export const sessions = sqliteTable("sessions", {
  id: text("id").primaryKey(), // random token
  userId: integer("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  expiresAt: integer("expires_at").notNull(),
  createdAt: integer("created_at")
    .notNull()
    .default(sql`(unixepoch('now') * 1000)`),
});

/**
 * Status login SSO GezyLogin yang sedang berjalan (sekali pakai).
 * Satu baris = satu kali klik "Masuk dengan GezyLogin": `state` dibuat
 * acak dan disimpan di sini (bukan di cookie browser), bersama PKCE
 * `code_verifier` yang nanti dipakai menukar authorization code.
 * Baris dihapus begitu callback diproses (berhasil atau gagal), dan
 * kedaluwarsa setelah 10 menit — sama dengan masa berlaku authorization
 * code di GezyLogin. Verifier disimpan di DB server (SQLite lokal,
 * sama tingkat kepercayaannya dengan tabel `sessions` yang menyimpan
 * token sesi mentah) dan tidak pernah dikirim ke browser.
 */
export const ssoStates = sqliteTable(
  "sso_states",
  {
    /** Nilai `state` acak (43 karakter base64url). Kunci pencariannya. */
    state: text("state").primaryKey(),
    /** PKCE `code_verifier` (43 karakter). Dipakai di POST /oauth/token. */
    codeVerifier: text("code_verifier").notNull(),
    /** `audience` dari Portal (`staff`/`participant`), bila ada. */
    audience: text("audience"),
    expiresAt: integer("expires_at").notNull(),
    createdAt: integer("created_at")
      .notNull()
      .default(sql`(unixepoch('now') * 1000)`),
  },
  (table) => [index("sso_states_expires_idx").on(table.expiresAt)],
);

/**
 * Kelas sekolah. Data bersama, bisa dilihat & dipakai oleh semua guru
 * (bukan milik eksklusif satu guru), karena satu kelas biasanya diajar oleh
 * beberapa guru mapel berbeda.
 * `createdByUserId` hanya mencatat siapa yang membuat kelas ini untuk audit,
 * bukan pembatas akses. Null jika pembuatnya sudah dihapus dari sistem.
 */
export const classes = sqliteTable("classes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  createdByUserId: integer("created_by_user_id").references(() => users.id, {
    onDelete: "set null",
  }),
  name: text("name").notNull(),
  level: text("level"),
  academicYear: text("academic_year"),
  /** Id kelas di GezyLogin (Directory). NULL = kelas lokal, bukan dari sync. */
  directoryClassId: integer("directory_class_id"),
  /** Kode kanonis pusat, mis. "7.1". */
  code: text("code"),
  /** Status di pusat: 'ACTIVE' | 'ARCHIVED'. */
  status: text("status").notNull().default("ACTIVE"),
  ...timestamps,
});

/** Siswa dalam suatu kelas. */
export const students = sqliteTable(
  "students",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    classId: integer("class_id")
      .notNull()
      .references(() => classes.id, { onDelete: "cascade" }),
    nis: text("nis"),
    name: text("name").notNull(),
    gender: text("gender", { enum: ["L", "P"] }),
    active: integer("active", { mode: "boolean" }).notNull().default(true),
    /** Username login siswa: NIS lokal sekolah (bagian pendek), unik antar-kelas. */
    loginId: text("login_id").unique(),
    /** Hash PIN login siswa. Null = akun belum diaktifkan oleh guru. */
    pinHash: text("pin_hash"),
    /** Id siswa (pengguna) di GezyLogin (Directory). NULL = belum dipetakan sync. */
    directoryStudentId: integer("directory_student_id"),
    ...timestamps,
  },
  (table) => [unique().on(table.classId, table.nis)],
);

/** Sesi login siswa (cookie session token -> student), terpisah dari sesi guru. */
export const studentSessions = sqliteTable("student_sessions", {
  id: text("id").primaryKey(), // random token
  studentId: integer("student_id")
    .notNull()
    .references(() => students.id, { onDelete: "cascade" }),
  expiresAt: integer("expires_at").notNull(),
  createdAt: integer("created_at")
    .notNull()
    .default(sql`(unixepoch('now') * 1000)`),
});

/** Jadwal mengajar mingguan (satu baris = satu sesi kelas+mapel). */
export const schedules = sqliteTable(
  "schedules",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    classId: integer("class_id")
      .notNull()
      .references(() => classes.id, { onDelete: "cascade" }),
    subject: text("subject").notNull(),
    /** 0 = Minggu, 1 = Senin, ..., 6 = Sabtu */
    dayOfWeek: integer("day_of_week").notNull(),
    startTime: text("start_time").notNull(), // HH:MM
    endTime: text("end_time").notNull(), // HH:MM
    room: text("room"),
    ...timestamps,
  },
  (table) => [
    index("schedules_user_day_start_idx").on(
      table.userId,
      table.dayOfWeek,
      table.startTime,
    ),
  ],
);

/** Jurnal mengajar harian, dibuat dari sebuah jadwal. */
export const journals = sqliteTable(
  "journals",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    scheduleId: integer("schedule_id")
      .notNull()
      .references(() => schedules.id, { onDelete: "cascade" }),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    classId: integer("class_id")
      .notNull()
      .references(() => classes.id, { onDelete: "cascade" }),
    /** Mapel yang dinormalisasi untuk mencegah jurnal ganda lintas jadwal. */
    subjectKey: text("subject_key").notNull(),
    date: text("date").notNull(), // YYYY-MM-DD
    topic: text("topic"),
    achievement: text("achievement"),
    reflection: text("reflection"),
    obstacle: text("obstacle"),
    followUpPlan: text("follow_up_plan"),
    presentCount: integer("present_count"),
    absentCount: integer("absent_count"),
    status: text("status", { enum: ["draft", "completed"] })
      .notNull()
      .default("draft"),
    ...timestamps,
  },
  (table) => [
    unique().on(table.scheduleId, table.date),
    unique().on(table.userId, table.classId, table.subjectKey, table.date),
  ],
);

/** Rencana komponen nilai per kelas + mapel (mis. UH, Tugas, PTS, PAS). */
export const assessmentPlans = sqliteTable("assessment_plans", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  classId: integer("class_id")
    .notNull()
    .references(() => classes.id, { onDelete: "cascade" }),
  subject: text("subject").notNull(),
  name: text("name").notNull(),
  weight: real("weight").notNull().default(1),
  sortOrder: integer("sort_order").notNull().default(0),
  ...timestamps,
});

/** Nilai siswa untuk suatu komponen penilaian. */
export const scores = sqliteTable(
  "scores",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    studentId: integer("student_id")
      .notNull()
      .references(() => students.id, { onDelete: "cascade" }),
    assessmentPlanId: integer("assessment_plan_id")
      .notNull()
      .references(() => assessmentPlans.id, { onDelete: "cascade" }),
    value: real("value"),
    ...timestamps,
  },
  (table) => [unique().on(table.studentId, table.assessmentPlanId)],
);

/** Absensi siswa per sesi jadwal per tanggal. */
export const attendance = sqliteTable(
  "attendance",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    studentId: integer("student_id")
      .notNull()
      .references(() => students.id, { onDelete: "cascade" }),
    scheduleId: integer("schedule_id")
      .notNull()
      .references(() => schedules.id, { onDelete: "cascade" }),
    date: text("date").notNull(), // YYYY-MM-DD
    status: text("status", { enum: ["H", "S", "I", "A"] }).notNull(),
    note: text("note"),
    ...timestamps,
  },
  (table) => [
    unique().on(table.studentId, table.scheduleId, table.date),
    index("attendance_schedule_date_idx").on(table.scheduleId, table.date),
  ],
);

/** Tautan perangkat KBM (disimpan di Google Drive), dikelompokkan per kategori. */
export const resources = sqliteTable("resources", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  category: text("category", {
    enum: ["PPT", "Video", "LKPD", "Bank Soal", "Lainnya"],
  }).notNull(),
  title: text("title").notNull(),
  url: text("url").notNull(),
  description: text("description"),
  ...timestamps,
});

/** Nilai visi sekolah. Dapat dikelola admin, dengan enam nilai awal dari seed. */
export const visionValues = sqliteTable("vision_values", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull().unique(),
  description: text("description"),
  sortOrder: integer("sort_order").notNull().default(0),
  ...timestamps,
});

/** Catatan observasi harian siswa oleh guru. */
export const anecdotalRecords = sqliteTable("anecdotal_records", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  studentId: integer("student_id").notNull().references(() => students.id, { onDelete: "cascade" }),
  teacherId: integer("teacher_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  eventDate: text("event_date").notNull(),
  eventTime: text("event_time"),
  location: text("location"),
  description: text("description").notNull(),
  category: text("category", { enum: ["positive", "needs_guidance"] }).notNull(),
  followUpNotes: text("follow_up_notes"),
  ...timestamps,
});

/** Nilai visi yang terkait ke satu catatan observasi. */
export const anecdotalRecordValues = sqliteTable("anecdotal_record_values", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  anecdotalRecordId: integer("anecdotal_record_id").notNull().references(() => anecdotalRecords.id, { onDelete: "cascade" }),
  visionValueId: integer("vision_value_id").notNull().references(() => visionValues.id, { onDelete: "cascade" }),
}, (table) => [unique().on(table.anecdotalRecordId, table.visionValueId)]);

/** Cache rekap akhir semester yang narasinya dapat dilengkapi guru. */
export const anecdotalSemesterSummaries = sqliteTable("anecdotal_semester_summaries", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  studentId: integer("student_id").notNull().references(() => students.id, { onDelete: "cascade" }),
  visionValueId: integer("vision_value_id").notNull().references(() => visionValues.id, { onDelete: "cascade" }),
  semester: text("semester").notNull(),
  academicYear: text("academic_year").notNull(),
  positiveCount: integer("positive_count").notNull().default(0),
  needsGuidanceCount: integer("needs_guidance_count").notNull().default(0),
  developmentCategory: text("development_category", { enum: ["BT", "MT", "MB", "SM"] }).notNull(),
  narrativeDescription: text("narrative_description"),
  generatedAt: integer("generated_at").notNull().default(sql`(unixepoch('now') * 1000)`),
  updatedAt: integer("updated_at").notNull().default(sql`(unixepoch('now') * 1000)`),
}, (table) => [unique().on(table.studentId, table.visionValueId, table.semester, table.academicYear)]);

/** Ambang jumlah catatan positif untuk kategori perkembangan, dapat diubah admin. */
export const anecdotalDevelopmentThresholds = sqliteTable("anecdotal_development_thresholds", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  category: text("category", { enum: ["BT", "MT", "MB", "SM"] }).notNull().unique(),
  minimumPositiveCount: integer("minimum_positive_count").notNull(),
  ...timestamps,
});

// ---------------------------------------------------------------------------
// Sinkronisasi Directory GezyLogin (pilot Fase 1, 12 Des 2026)
// ---------------------------------------------------------------------------

/**
 * Mapel dari GezyLogin (Directory). Teach sebelumnya tidak punya tabel
 * mapel — mapel hanya teks bebas di schedules.subject. Tabel ini adalah
 * daftar rujukan + sumber pemetaan kode -> nama; schedules.subject
 * tetap teks bebas pada pilot ini.
 */
export const subjects = sqliteTable(
  "subjects",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** Id mapel di GezyLogin (Directory). */
    directorySubjectId: integer("directory_subject_id"),
    /** Kode kanonis pusat, mis. "MTK". */
    code: text("code").notNull(),
    /** Nama dari pusat, mis. "Matematika (Umum)". */
    name: text("name").notNull(),
    isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
    ...timestamps,
  },
  (table) => [
    unique().on(table.directorySubjectId),
    unique().on(table.code),
  ],
);

/**
 * Penugasan guru dari pusat ("benih jadwal"). BUKAN schedules:
 * Directory tidak punya hari/jam/ruang, jadi penugasan disimpan di sini
 * untuk dilengkapi guru menjadi jadwal. Baris untuk satu periode yang
 * tidak muncul lagi di pusat dihapus saat sync periode itu (hanya tabel
 * ini yang boleh dihapus sync — tidak ada data khas aplikasi yang
 * bergantung padanya).
 */
export const directoryTeacherAssignments = sqliteTable(
  "directory_teacher_assignments",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** Id penugasan di GezyLogin (Directory). */
    directoryAssignmentId: integer("directory_assignment_id").notNull(),
    teacherUserId: integer("teacher_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    classId: integer("class_id")
      .notNull()
      .references(() => classes.id, { onDelete: "cascade" }),
    /** Kode mapel pusat, mis. "MTK". */
    subjectCode: text("subject_code").notNull(),
    /** Nama mapel dari pusat. */
    subjectName: text("subject_name"),
    academicYear: text("academic_year"),
    /** Semester Teach: "1" (Ganjil) atau "2" (Genap). */
    semester: text("semester"),
    ...timestamps,
  },
  (table) => [unique().on(table.directoryAssignmentId)],
);

/**
 * Catatan tiap kali sinkronisasi Directory dijalankan. Satu baris =
 * satu kali tekan tombol (atau satu panggilan API). `counts` dan
 * `errors` adalah JSON: { entitas: { dibuat, diperbarui, dilewati,
 * gagal } } dan [{ entitas, kunci, pesan }]. `lastEventId` dicatat
 * untuk umpan inkremental /changes di masa depan (pilot ini selalu
 * sync penuh, jadi nilainya 0).
 */
export const syncRuns = sqliteTable("sync_runs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  triggeredByUserId: integer("triggered_by_user_id").references(
    () => users.id,
    { onDelete: "set null" },
  ),
  triggeredByName: text("triggered_by_name").notNull(),
  /** 'full' = sync penuh; 'dry_run' = hanya simulasi, tidak menulis. */
  mode: text("mode").notNull(),
  /** 'berjalan' | 'selesai' | 'gagal'. */
  status: text("status").notNull(),
  /** JSON jumlah per entitas. */
  counts: text("counts").notNull(),
  /** JSON daftar error. */
  errors: text("errors").notNull(),
  lastEventId: integer("last_event_id"),
  startedAt: integer("started_at")
    .notNull()
    .default(sql`(unixepoch('now') * 1000)`),
  finishedAt: integer("finished_at"),
  ...timestamps,
});

/**
 * Keadaan sinkronisasi otomatis data master GezyLogin (1.4.0), satu
 * baris tunggal id=1. Otomatis hanya menerapkan sesudah pernah ada
 * sinkronisasi manual berhasil: `initialManualSyncAt` diisi dari
 * riwayat sync_runs manual (mode 'full', status 'selesai', pemicu
 * pengguna) atau saat sinkronisasi manual selesai sesudah 1.4.0.
 * `lastSyncedVersion` hanya dimajukan bila Baris Gagal = 0; status
 * 'sebagian'/'gagal' tidak memajukannya supaya dicoba lagi putaran
 * berikutnya. `waitingReportedVersion` mencegah laporan status
 * 'menunggu' yang sama dikirim berulang ke pusat.
 */
export const directorySyncState = sqliteTable("directory_sync_state", {
  id: integer("id").primaryKey(),
  /** Saklar admin: true = Otomatis (bawaan), false = Manual. */
  autoEnabled: integer("auto_enabled", { mode: "boolean" })
    .notNull()
    .default(true),
  /** Versi pusat terakhir yang berhasil diterapkan penuh. */
  lastSyncedVersion: integer("last_synced_version"),
  /** Versi pusat terakhir yang diketahui dari cek versi. */
  centralVersion: integer("central_version"),
  /** changed_at pusat terakhir yang diketahui (teks apa adanya). */
  centralChangedAt: text("central_changed_at"),
  /** Waktu cek versi terakhir (epoch ms). */
  lastCheckedAt: integer("last_checked_at"),
  /** Waktu sinkronisasi (manual/otomatis) terakhir selesai (epoch ms). */
  lastSyncAt: integer("last_sync_at"),
  /** 'menunggu' | 'berhasil' | 'sebagian' | 'gagal'. */
  lastStatus: text("last_status").notNull().default("menunggu"),
  /** Jumlah Baris Gagal sinkronisasi terakhir. */
  failedRows: integer("failed_rows").notNull().default(0),
  /** Pesan terakhir untuk admin (tanpa rahasia). */
  lastMessage: text("last_message"),
  /** Pemicu terakhir: 'ketukan' | 'berkala' | 'harian' | 'manual' | 'mulai'. */
  lastTrigger: text("last_trigger"),
  /** Gerbang awal: waktu sinkronisasi manual berhasil pertama diketahui. */
  initialManualSyncAt: integer("initial_manual_sync_at"),
  /** Versi pusat yang sudah dilaporkan 'menunggu' ke pusat. */
  waitingReportedVersion: integer("waiting_reported_version"),
  ...timestamps,
});

// ---------------------------------------------------------------------------
// Relasi (dipakai oleh Drizzle query API, mis. db.query.classes.findMany({ with }))
// ---------------------------------------------------------------------------

export const usersRelations = relations(users, ({ many }) => ({
  createdClasses: many(classes),
  schedules: many(schedules),
  resources: many(resources),
  anecdotalRecords: many(anecdotalRecords),
  sessions: many(sessions),
}));

export const classesRelations = relations(classes, ({ one, many }) => ({
  createdBy: one(users, {
    fields: [classes.createdByUserId],
    references: [users.id],
  }),
  students: many(students),
  schedules: many(schedules),
  assessmentPlans: many(assessmentPlans),
  anecdotalRecords: many(anecdotalRecords),
  anecdotalSemesterSummaries: many(anecdotalSemesterSummaries),
}));

export const studentsRelations = relations(students, ({ one, many }) => ({
  class: one(classes, {
    fields: [students.classId],
    references: [classes.id],
  }),
  scores: many(scores),
  attendance: many(attendance),
  sessions: many(studentSessions),
  anecdotalRecords: many(anecdotalRecords),
  anecdotalSemesterSummaries: many(anecdotalSemesterSummaries),
}));

export const studentSessionsRelations = relations(
  studentSessions,
  ({ one }) => ({
    student: one(students, {
      fields: [studentSessions.studentId],
      references: [students.id],
    }),
  }),
);

export const schedulesRelations = relations(schedules, ({ one, many }) => ({
  user: one(users, { fields: [schedules.userId], references: [users.id] }),
  class: one(classes, {
    fields: [schedules.classId],
    references: [classes.id],
  }),
  journals: many(journals),
  attendance: many(attendance),
}));

export const journalsRelations = relations(journals, ({ one }) => ({
  schedule: one(schedules, {
    fields: [journals.scheduleId],
    references: [schedules.id],
  }),
}));

export const assessmentPlansRelations = relations(
  assessmentPlans,
  ({ one, many }) => ({
    class: one(classes, {
      fields: [assessmentPlans.classId],
      references: [classes.id],
    }),
    scores: many(scores),
  }),
);

export const scoresRelations = relations(scores, ({ one }) => ({
  student: one(students, {
    fields: [scores.studentId],
    references: [students.id],
  }),
  assessmentPlan: one(assessmentPlans, {
    fields: [scores.assessmentPlanId],
    references: [assessmentPlans.id],
  }),
}));

export const attendanceRelations = relations(attendance, ({ one }) => ({
  student: one(students, {
    fields: [attendance.studentId],
    references: [students.id],
  }),
  schedule: one(schedules, {
    fields: [attendance.scheduleId],
    references: [schedules.id],
  }),
}));

export const resourcesRelations = relations(resources, ({ one }) => ({
  user: one(users, { fields: [resources.userId], references: [users.id] }),
}));

export const visionValuesRelations = relations(visionValues, ({ many }) => ({
  recordValues: many(anecdotalRecordValues),
  semesterSummaries: many(anecdotalSemesterSummaries),
}));

export const anecdotalRecordsRelations = relations(anecdotalRecords, ({ one, many }) => ({
  student: one(students, { fields: [anecdotalRecords.studentId], references: [students.id] }),
  teacher: one(users, { fields: [anecdotalRecords.teacherId], references: [users.id] }),
  values: many(anecdotalRecordValues),
}));

export const anecdotalRecordValuesRelations = relations(anecdotalRecordValues, ({ one }) => ({
  record: one(anecdotalRecords, { fields: [anecdotalRecordValues.anecdotalRecordId], references: [anecdotalRecords.id] }),
  visionValue: one(visionValues, { fields: [anecdotalRecordValues.visionValueId], references: [visionValues.id] }),
}));

export const anecdotalSemesterSummariesRelations = relations(anecdotalSemesterSummaries, ({ one }) => ({
  student: one(students, { fields: [anecdotalSemesterSummaries.studentId], references: [students.id] }),
  visionValue: one(visionValues, { fields: [anecdotalSemesterSummaries.visionValueId], references: [visionValues.id] }),
}));

export const sessionsRelations = relations(sessions, ({ one }) => ({
  user: one(users, { fields: [sessions.userId], references: [users.id] }),
}));
