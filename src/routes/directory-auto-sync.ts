import { Hono } from "hono";
import {
  requestAutoSyncCheck,
  verifyKnockSignature,
} from "../services/directory-auto-sync.service";

/**
 * Penerima ketukan webhook GezyLogin (1.4.0):
 * POST /api/directory-sync/knock
 *
 * Ketukan HANYA sinyal "data master berubah" — badan permintaan tidak
 * dipercaya dan tidak dipakai sebagai data. Klien lalu cek versi +
 * tarik data dengan kredensial Directory-nya sendiri di latar
 * belakang; responsnya cepat 202.
 *
 * Bila env GEZYLOGIN_WEBHOOK_SECRET diisi, tanda tangan diverifikasi:
 * HMAC-SHA256 hex atas body mentah, header X-Gezy-Signature (awalan
 * "sha256=" diterima). Format ini asumsi kontrak bersama — format
 * tanda tangan GezyLogin tidak terdokumentasi di repo klien ini.
 * Tanda tangan salah/hilang -> 401 dan tidak ada cek yang dimulai.
 * Bila secret kosong, ketukan diterima sebagai sinyal saja (yang
 * terburuk dari ketukan palsu hanyalah satu cek versi ke pusat).
 *
 * Rute ini dipasang di src/index.ts SEBELUM requireAuth /api/*:
 * pemanggilnya server GezyLogin, bukan sesi pengguna Teach.
 */
export const directoryKnockRoutes = new Hono();

directoryKnockRoutes.post("/api/directory-sync/knock", async (c) => {
  // Ketukan hanya sinyal kecil; body raksasa ditolak sebelum dibaca.
  const contentLength = Number(c.req.header("Content-Length") ?? 0);
  if (contentLength > 64 * 1024) {
    return c.json({ ok: false, error: "Body ketukan terlalu besar." }, 413);
  }
  const rawBody = await c.req.text().catch(() => "");
  const secret = process.env.GEZYLOGIN_WEBHOOK_SECRET ?? "";
  if (
    secret &&
    !verifyKnockSignature(rawBody, c.req.header("X-Gezy-Signature"), secret)
  ) {
    return c.json({ ok: false, error: "Tanda tangan ketukan tidak sah." }, 401);
  }
  const result = requestAutoSyncCheck("ketukan");
  return c.json(
    {
      ok: true,
      accepted: result.accepted,
      ...(result.accepted
        ? { coalesced: result.coalesced }
        : { reason: "GEZYLOGIN_AUTO_SYNC=0" }),
    },
    202,
  );
});
