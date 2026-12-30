// Tests wipe tables, signing keys included, so they never touch the real database.
import pg from 'pg';

export async function testDatabaseUrl(): Promise<string> {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://apkf:apkf@127.0.0.1:55432/apkf');
  const name = `${url.pathname.slice(1)}_test`;
  if (!/^\w+$/.test(name)) throw new Error('unexpected database name');
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name}`);
  } catch (error) {
    // 42P04: it exists. 23505: another test created it at the same moment.
    if (!['42P04', '23505'].includes((error as { code?: string }).code ?? '')) throw error;
  } finally {
    await admin.end();
  }
  url.pathname = `/${name}`;
  return url.href;
}
