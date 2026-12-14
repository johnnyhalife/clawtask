import type Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';

let lastCheck: { token: string; hashes: string[]; collides: boolean } | undefined;

export function configuredApprovalToken(db: Database.Database): string | undefined {
  const token = process.env.CLAWTASK_APPROVAL_TOKEN;
  if (!token || token.length < 32 || token !== token.trim() || token === process.env.CLAWTASK_UI_TOKEN) return;

  // Check both stored plaintext and the hashes used for authentication, including legacy hash-only keys.
  const credentials = db.prepare('SELECT apiKey, apiKeyHash FROM agents UNION ALL SELECT apiKey, apiKeyHash FROM external_systems')
    .all() as { apiKey: string; apiKeyHash: string }[];
  if (credentials.some(row => row.apiKey === token)) return;
  const hashes = credentials.map(row => row.apiKeyHash).sort();
  // Re-read the credential set on every check; only reuse bcrypt work for the exact same inputs.
  if (lastCheck?.token !== token || lastCheck.hashes.length !== hashes.length
    || hashes.some((hash, index) => hash !== lastCheck?.hashes[index])) {
    lastCheck = { token, hashes, collides: hashes.some(hash => bcrypt.compareSync(token, hash)) };
  }
  return lastCheck.collides ? undefined : token;
}
