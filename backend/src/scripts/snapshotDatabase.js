/** Local consistent SQLite snapshot without copying live WAL files. */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createClient } from '@libsql/client';
import config from '../config.js';

const args = process.argv.slice(2);
const index = args.indexOf('--out');
const destination = index >= 0 && args[index + 1] ? path.resolve(args[index + 1]) : null;
let db;
try {
  if (!destination) throw new Error('Usage: npm run db:snapshot -- --out <new sqlite file>');
  if (!fs.statSync(config.databaseFile, { throwIfNoEntry: false })?.isFile()) throw new Error('No existing SQLite database file.');
  if (fs.existsSync(destination)) throw new Error('Destination already exists; choose a new file.');
  if (!fs.statSync(path.dirname(destination), { throwIfNoEntry: false })?.isDirectory()) throw new Error('Destination directory must exist.');
  db = createClient({ url: pathToFileURL(config.databaseFile).href });
  await db.execute({ sql: 'VACUUM INTO ?', args: [destination] });
  const snapshot = createClient({ url: pathToFileURL(destination).href });
  try {
    const result = await snapshot.execute('PRAGMA quick_check(1)');
    if (result.rows[0]?.[0] !== 'ok') throw new Error('Snapshot integrity check failed.');
    console.log(`Verified SQLite snapshot: ${destination}`);
  } finally { snapshot.close(); }
} catch (error) {
  console.error(`SQLite snapshot failed: ${error.message}`);
  process.exitCode = 1;
} finally { db?.close(); }
