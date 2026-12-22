import { describe, expect, it, vi } from 'vitest';
vi.mock('server-only', () => ({}));
import { BACKUP_ATTEMPTS, backupGaveUp, backupKey, backupWeek, encryptBackup, decryptBackup, weeklyBackup } from '@/lib/server/jobs/backup';
import type { JobContext } from '@/lib/server/jobs/shared';
describe('encrypted weekly export', () => {
  const key = Buffer.alloc(32, 7), path = 'weekly/2026-11-02/contacts/000000.jsonl.enc';
  it('encrypts content with authenticated encryption and no plain contact details', () => {
    const plain = Buffer.from('{"email":"fiction@example.com"}\n');
    const encrypted = encryptBackup(plain, key, path);
    expect(encrypted.toString()).not.toContain('fiction@example.com');
    expect(decryptBackup(encrypted, key, path)).toEqual(plain);
  });
  it('fails authentication for tampering, a wrong key or a different chunk path', () => {
    const encrypted = encryptBackup(Buffer.from('test'), key, path), altered = Buffer.from(encrypted); altered[altered.length - 1] ^= 1;
    expect(() => decryptBackup(altered, key, path)).toThrow();
    expect(() => decryptBackup(encrypted, Buffer.alloc(32, 8), path)).toThrow();
    expect(() => decryptBackup(encrypted, key, `${path}-other`)).toThrow();
  });
  it('uses a fresh IV on every encryption', () => expect(encryptBackup(Buffer.from('same'), key, path)).not.toEqual(encryptBackup(Buffer.from('same'), key, path)));
  it('requires a 32-byte base64 environment key', () => { expect(backupKey(key.toString('base64'))).toEqual(key); expect(() => backupKey('short')).toThrow(); });
  it('uses Monday as the weekly backup identity', () => { expect(backupWeek('2026-11-04')).toBe('2026-11-02'); expect(backupWeek('2026-11-08')).toBe('2026-11-02'); });
});

type Row = Record<string, string | number>;
// A stand-in for the database that, like the real one, refuses to filter or sort on a column a table doesn't have.
function fakeDatabase(tables: Record<string, Row[]>, plan: unknown, job: { status: string; attempts: number } | null = null) {
  const files = new Map<string, Buffer>();
  const from = (table: string) => {
    let rows = [...(tables[table] ?? [])], error: unknown = null; const sorts: string[] = [];
    const need = (column: string) => { if (rows.length && !(column in rows[0])) error = { message: `column ${table}.${column} does not exist` }; };
    const finish = (start: number, end: number) => {
      const compare = (a: Row, b: Row) => { for (const c of sorts) { if (a[c] < b[c]) return -1; if (a[c] > b[c]) return 1; } return 0; };
      return Promise.resolve(error ? { data: null, error } : { data: rows.sort(compare).slice(start, end), error: null });
    };
    const query = {
      select: () => query, eq: () => query, maybeSingle: () => Promise.resolve({ data: job, error: null }),
      lte: (c: string, v: string) => { need(c); rows = rows.filter((row) => row[c] <= v); return query; },
      gt: (c: string, v: string | number) => { need(c); rows = rows.filter((row) => row[c] > v); return query; },
      order: (c: string) => { need(c); sorts.push(c); return query; },
      limit: (n: number) => finish(0, n), range: (a: number, b: number) => finish(a, b + 1),
    };
    return query;
  };
  const upload = (path: string, body: Buffer) => { files.set(path, body); return Promise.resolve({ error: null }); };
  const db = { from, rpc: () => Promise.resolve({ data: plan, error: null }), storage: { from: () => ({ upload }) } };
  return { context: { db, now: new Date('2026-12-22T00:00:00Z') } as unknown as JobContext, files };
}
describe('weekly export of every table', () => {
  const secret = Buffer.alloc(32, 7), many = (n: number, row: (i: number) => Row) => Array.from({ length: n }, (_, i) => row(i));
  const tables: Record<string, Row[]> = {
    leads: [...many(2500, (i) => ({ id: String(i).padStart(5, '0'), created_at: '2026-12-01' })), { id: '99999', created_at: '2026-12-23' }],
    blocked: many(2000, (i) => ({ p9: String(400000000 + i) })),
    copies: many(1500, (i) => ({ id: i })), loose: many(3, (i) => ({ note: i })), empty: [],
  };
  const plan = [
    { table: 'blocked', key: 'p9', sort: ['p9'], created: false }, { table: 'copies', key: null, sort: ['id'], created: false },
    { table: 'empty', key: 'id', sort: ['id'], created: true }, { table: 'leads', key: 'id', sort: ['id'], created: true },
    { table: 'loose', key: null, sort: [], created: false },
  ];
  it('saves every row once, with or without id and created_at, and leaves out rows added later', async () => {
    vi.stubEnv('BACKUP_ENCRYPTION_KEY', secret.toString('base64'));
    const { context, files } = fakeDatabase(tables, plan);
    expect(await weeklyBackup(context)).toBe(2500 + 2000 + 1500 + 3);
    const saved = (table: string) => [...files].filter(([path]) => path.includes(`/${table}/`)).flatMap(([path, body]) => decryptBackup(body, secret, path).toString().trim().split('\n'));
    for (const [table, count] of [['leads', 2500], ['blocked', 2000], ['copies', 1500], ['loose', 3], ['empty', 0]] as const) {
      expect(saved(table)).toHaveLength(count); expect(new Set(saved(table)).size).toBe(count);
    }
    expect([...files.keys()].at(-1)).toBe('weekly/2026-12-21/manifest.json.enc');
    vi.unstubAllEnvs();
  });
  it('refuses an unexpected table list', async () => {
    vi.stubEnv('BACKUP_ENCRYPTION_KEY', secret.toString('base64'));
    await expect(weeklyBackup(fakeDatabase({}, null).context)).rejects.toThrow('backup_schema_failed');
    await expect(weeklyBackup(fakeDatabase({}, [{ table: 'a;b', key: null, sort: [], created: false }]).context)).rejects.toThrow('invalid_backup_table');
    vi.unstubAllEnvs();
  });
  it('gives up after a few failed tries instead of looping', async () => {
    const gaveUp = (job: { status: string; attempts: number } | null) => backupGaveUp(fakeDatabase({}, [], job).context, 'weekly_backup:2026-12-21');
    expect(await gaveUp(null)).toBe(false);
    expect(await gaveUp({ status: 'failed', attempts: BACKUP_ATTEMPTS - 1 })).toBe(false);
    expect(await gaveUp({ status: 'failed', attempts: BACKUP_ATTEMPTS })).toBe(true);
    expect(await gaveUp({ status: 'running', attempts: BACKUP_ATTEMPTS })).toBe(true);
    expect(await gaveUp({ status: 'done', attempts: 9 })).toBe(false);
  });
});
