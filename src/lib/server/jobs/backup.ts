import 'server-only';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { localClock, type JobContext } from './shared';

const MAGIC = Buffer.from('LUMENB1\n');
const BACKUP_PAGE = 1000;
export const BACKUP_ATTEMPTS = 3;
interface TablePlan { table: string; key: string | null; sort: string[]; created: boolean }
const NAME = /^[a-z][a-z0-9_]*$/;
function readPlan(value: unknown): TablePlan[] {
  if (!Array.isArray(value) || !value.length) throw new Error('backup_schema_failed');
  for (const item of value as TablePlan[]) {
    if (!NAME.test(item.table) || (item.key !== null && !NAME.test(item.key)) || !Array.isArray(item.sort) || !item.sort.every((column) => NAME.test(column))) throw new Error('invalid_backup_table');
  }
  return value as TablePlan[];
}
// A backup that keeps failing re-reads the whole database every five minutes, which has twice worn the database down
// (Dec 2026). After three tries it stops until next week; set the job's attempts back to 0 to try again.
export async function backupGaveUp(context: JobContext, key: string): Promise<boolean> {
  const job = await context.db.from('job_runs').select('status,attempts').eq('key', key).maybeSingle();
  if (job.error) throw new Error('backup_status_failed');
  return !!job.data && job.data.status !== 'done' && job.data.attempts >= BACKUP_ATTEMPTS;
}
export function backupKey(value = process.env.BACKUP_ENCRYPTION_KEY): Buffer {
  if (!value || !/^[A-Za-z0-9+/]{43}=$/.test(value)) throw new Error('backup_key_must_be_32_bytes_base64');
  const key = Buffer.from(value, 'base64'); if (key.length !== 32) throw new Error('backup_key_must_be_32_bytes_base64'); return key;
}
export function encryptBackup(content: Uint8Array, key: Buffer, path: string): Buffer {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv); cipher.setAAD(Buffer.from(path));
  const ciphertext = Buffer.concat([cipher.update(content), cipher.final()]);
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), ciphertext]);
}
export function decryptBackup(content: Buffer, key: Buffer, path: string): Buffer {
  if (content.length < MAGIC.length + 28 || !content.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('unsupported_backup_format');
  const decipher = createDecipheriv('aes-256-gcm', key, content.subarray(MAGIC.length, MAGIC.length + 12));
  decipher.setAAD(Buffer.from(path)); decipher.setAuthTag(content.subarray(MAGIC.length + 12, MAGIC.length + 28));
  return Buffer.concat([decipher.update(content.subarray(MAGIC.length + 28)), decipher.final()]);
}
export function backupWeek(day: string): string {
  const date = new Date(`${day}T12:00:00Z`), weekday = date.getUTCDay(); date.setUTCDate(date.getUTCDate() - ((weekday + 6) % 7)); return date.toISOString().slice(0, 10);
}
export async function weeklyBackup(context: JobContext): Promise<number> {
  const key = backupKey(), prefix = `weekly/${backupWeek(localClock(context.now).day)}`, snapshotAt = context.now.toISOString();
  const plan = await context.db.rpc('backup_table_plan');
  if (plan.error) throw new Error('backup_schema_failed');
  const manifest: { format: string; created_at: string; consistency: string; chunks: { table: string; path: string; rows: number; sha256: string }[] } = { format: 'lumen-encrypted-logical-v1', created_at: snapshotAt, consistency: 'Logical paginated export; use Supabase daily backups for a transaction-consistent database restore.', chunks: [] };
  let rows = 0;
  for (const { table, key: cursor, sort, created } of readPlan(plan.data)) {
    // Keyset pages of 1,000 (19 Dec 2026): offset pages of 100 rescanned the table on every page, so the 86,000-row
    // call_leads export never finished inside the function's time limit, restarted every lease and drained the disk.
    // Tables without a single-column primary key (small one-off copies) have nothing safe to page by, so use offsets.
    let last: string | number | null = null;
    for (let page = 0; page < 500; page += 1) {
      let query = context.db.from(table).select('*');
      if (created) query = query.lte('created_at', snapshotAt);
      if (cursor && last !== null) query = query.gt(cursor, last);
      for (const column of cursor ? [cursor] : sort) query = query.order(column);
      const result = await (cursor ? query.limit(BACKUP_PAGE) : query.range(page * BACKUP_PAGE, (page + 1) * BACKUP_PAGE - 1));
      if (result.error) throw new Error('backup_table_read_failed');
      const data = (result.data ?? []) as Record<string, unknown>[];
      if (!data.length) break;
      if (cursor) last = data[data.length - 1][cursor] as string | number;
      const path = `${prefix}/${table}/${String(page).padStart(6, '0')}.jsonl.enc`;
      const plain = Buffer.from(data.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8');
      const encrypted = encryptBackup(plain, key, path);
      const uploaded = await context.db.storage.from('crm-backups').upload(path, encrypted, { contentType: 'application/octet-stream', upsert: true, cacheControl: '0' });
      if (uploaded.error) throw new Error('backup_upload_failed');
      manifest.chunks.push({ table, path, rows: data.length, sha256: createHash('sha256').update(encrypted).digest('hex') }); rows += data.length;
      if (data.length < BACKUP_PAGE) break;
      if (page === 499) throw new Error('backup_table_limit_reached');
    }
  }
  const manifestPath = `${prefix}/manifest.json.enc`;
  const upload = await context.db.storage.from('crm-backups').upload(manifestPath, encryptBackup(Buffer.from(JSON.stringify(manifest)), key, manifestPath), { contentType: 'application/octet-stream', upsert: true, cacheControl: '0' });
  if (upload.error) throw new Error('backup_manifest_failed');
  return rows;
}
export async function expireOldBackups(context: JobContext): Promise<number> {
  const oldest = new Date(context.now.getTime() - 35 * 86400_000).toISOString().slice(0, 10);
  const directories = await context.db.storage.from('crm-backups').list('weekly', { limit: 100, sortBy: { column: 'name', order: 'asc' } });
  if (directories.error) throw new Error('backup_retention_list_failed');
  let count = 0;
  const collect = async (prefix: string, depth = 0): Promise<string[]> => {
    if (depth > 2) throw new Error('unexpected_backup_directory');
    const files: string[] = [];
    for (let offset = 0; offset < 100_000; offset += 1000) {
      const result = await context.db.storage.from('crm-backups').list(prefix, { limit: 1000, offset });
      if (result.error) throw new Error('backup_retention_list_failed');
      for (const entry of result.data ?? []) {
        if (entry.id) files.push(`${prefix}/${entry.name}`); else files.push(...await collect(`${prefix}/${entry.name}`, depth + 1));
      }
      if (!result.data || result.data.length < 1000) break;
    }
    return files;
  };
  for (const directory of directories.data ?? []) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(directory.name) || directory.name >= oldest) continue;
    const paths = await collect(`weekly/${directory.name}`);
    for (let offset = 0; offset < paths.length; offset += 100) {
      const removed = await context.db.storage.from('crm-backups').remove(paths.slice(offset, offset + 100));
      if (removed.error) throw new Error('backup_retention_remove_failed');
      count += Math.min(100, paths.length - offset);
    }
  }
  return count;
}
