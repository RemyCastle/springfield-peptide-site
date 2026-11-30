/**
 * Single-use nonce store shared by the signed hand-off endpoints: the browser /handoff and the
 * server-side /handoff-session proxy. ONE table, so a given token's nonce is single-use across
 * BOTH endpoints — a token consumed at one can't be replayed at the other.
 */

export async function ensureNonceTable(db) {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS remy_admin_handoff_nonces (
         nonce TEXT PRIMARY KEY,
         created_at TEXT NOT NULL DEFAULT (datetime('now'))
       )`
    )
    .run();
}

/** Claim the nonce: true on first use, false on replay. Throws on DB trouble (caller fails closed). */
export async function claimNonce(db, nonce) {
  await ensureNonceTable(db);
  await db.prepare("DELETE FROM remy_admin_handoff_nonces WHERE created_at < datetime('now', '-10 minutes')").run();
  const r = await db
    .prepare('INSERT INTO remy_admin_handoff_nonces (nonce) VALUES (?) ON CONFLICT(nonce) DO NOTHING')
    .bind(nonce)
    .run();
  return Number(r && r.meta && r.meta.changes) === 1;
}
