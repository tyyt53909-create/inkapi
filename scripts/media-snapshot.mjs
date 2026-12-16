import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Read references from the SQLite snapshot, never the changing source database.
export function mediaReferences(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='media_assets'").get()) return [];
    return db.prepare(
      "SELECT object_key AS key, sha256, bytes FROM media_assets WHERE visibility IN ('staging','published')",
    ).all();
  } finally {
    db.close();
  }
}

export async function copyMediaSnapshot(src, dest, references, expected) {
  fs.mkdirSync(dest, { mode: 0o700 });
  const files = [];
  async function visit(relative) {
    const dir = path.join(src, relative);
    if (!fs.lstatSync(dir).isDirectory()) throw new Error('Invalid media directory');
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const key = path.join(relative, entry.name);
      const target = path.join(dest, key);
      if (entry.isDirectory()) {
        fs.mkdirSync(target, { mode: 0o700 });
        await visit(key);
      } else {
        if (!entry.isFile()) throw new Error('Unexpected media entry');
        fs.copyFileSync(path.join(src, key), target, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(target, 0o600);
        const hash = crypto.createHash('sha256');
        for await (const chunk of fs.createReadStream(target)) hash.update(chunk);
        files.push({ key, bytes: fs.statSync(target).size, sha256: hash.digest('hex') });
      }
    }
  }
  await visit('');
  const recorded = new Map(files.map(f => [f.key, f]));
  if (expected && expected.length !== files.length) throw new Error('Media file count mismatch');
  for (const file of [...references, ...(expected ?? [])]) {
    const actual = recorded.get(file.key);
    if (!actual || actual.bytes !== file.bytes || actual.sha256 !== file.sha256) {
      throw new Error('Missing or corrupted media object (SHA-256 mismatch)');
    }
  }
  return files;
}
