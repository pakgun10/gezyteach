import { eq, sql } from "drizzle-orm";
import { db } from "../db";
import { sessions, users } from "../db/schema";

const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 7; // 7 hari

export type UserRole = "admin" | "guru";

export type SessionUser = {
  id: number;
  name: string;
  email: string;
  nip: string | null;
  role: UserRole;
  /** Id pengguna di GezyLogin (sub). Null = akun lokal belum terpetakan. */
  directoryUserId: number | null;
};

function generateSessionId(): string {
  return crypto.randomUUID();
}

export async function verifyCredentials(email: string, password: string) {
  // Normalisasi email saat login (audit sinkronisasi §5): pencocokan
  // sync memakai email huruf kecil + trim, jadi login harus memakai
  // aturan yang sama — kalau tidak, "Guru@Sekolah.id" tidak akan cocok
  // dengan "guru@sekolah.id" yang ditulis sync. Perbandingan memakai
  // lower() di SQL supaya email lama yang tersimpan dengan huruf besar
  // tetap bisa login.
  const normalized = email.trim().toLowerCase();
  const [user] = await db
    .select()
    .from(users)
    .where(sql`lower(${users.email}) = ${normalized}`)
    .limit(1);

  if (!user) return null;

  // Akun yang dinonaktifkan di pusat (ditandai sync Directory) tidak
  // boleh masuk lewat login lokal. Pesan sengaja sama dengan akun
  // nonaktif lainnya supaya tidak membocorkan asal penandanya.
  if (user.directoryStatus === "nonaktif") return null;

  const valid = await Bun.password.verify(password, user.passwordHash);
  if (!valid) return null;

  return user;
}

export async function createSession(userId: number): Promise<{
  id: string;
  expiresAt: number;
}> {
  const id = generateSessionId();
  const expiresAt = Date.now() + SESSION_TTL_MS;

  await db.insert(sessions).values({ id, userId, expiresAt });

  return { id, expiresAt };
}

export async function getSessionUser(
  sessionId: string | undefined,
): Promise<SessionUser | null> {
  if (!sessionId) return null;

  const [sessionUser] = await db
    .select({
      expiresAt: sessions.expiresAt,
      id: users.id,
      name: users.name,
      email: users.email,
      nip: users.nip,
      role: users.role,
      directoryUserId: users.directoryUserId,
    })
    .from(sessions)
    .innerJoin(users, eq(sessions.userId, users.id))
    .where(eq(sessions.id, sessionId))
    .limit(1);

  if (!sessionUser) return null;

  if (sessionUser.expiresAt < Date.now()) {
    await db.delete(sessions).where(eq(sessions.id, sessionId));
    return null;
  }

  return {
    id: sessionUser.id,
    name: sessionUser.name,
    email: sessionUser.email,
    nip: sessionUser.nip ?? null,
    role: sessionUser.role as UserRole,
    directoryUserId: sessionUser.directoryUserId ?? null,
  };
}

export async function destroySession(sessionId: string | undefined) {
  if (!sessionId) return;
  await db.delete(sessions).where(eq(sessions.id, sessionId));
}

export type ChangePasswordResult =
  { ok: true } | { ok: false; error: "invalid_current" | "too_short" };

const MIN_PASSWORD_LENGTH = 8;

export async function changePassword(
  userId: number,
  currentPassword: string,
  newPassword: string,
): Promise<ChangePasswordResult> {
  const user = await db.query.users.findFirst({
    where: (u, { eq: eqFn }) => eqFn(u.id, userId),
  });

  if (!user) return { ok: false, error: "invalid_current" };

  const valid = await Bun.password.verify(currentPassword, user.passwordHash);
  if (!valid) return { ok: false, error: "invalid_current" };

  if (newPassword.length < MIN_PASSWORD_LENGTH) {
    return { ok: false, error: "too_short" };
  }

  const passwordHash = await Bun.password.hash(newPassword);

  await db
    .update(users)
    .set({ passwordHash, updatedAt: Date.now() })
    .where(eq(users.id, userId));

  return { ok: true };
}
