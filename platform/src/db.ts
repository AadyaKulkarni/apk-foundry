// Postgres is the source of truth for job state. Every change is a conditional
// update, so a late or duplicate worker cannot overwrite a newer result.
import pg from 'pg';

export const TERMINAL = ['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT'] as const;
export type State = 'QUEUED' | 'BUILDING' | 'SIGNING' | (typeof TERMINAL)[number];
export const isTerminal = (state: State) => (TERMINAL as readonly string[]).includes(state);

export interface Artifact { name: string; size: number; sha256: string }

/** What the signer read from the finished APK. */
export interface ApkInfo {
  package: string;
  versionCode: string;
  versionName: string;
  minSdk: string;
  targetSdk: string;
  permissions: string[];
  debuggable: boolean;
}
export type SignedArtifact = Artifact & ApkInfo & { certSha256: string };

export interface KeyRecord { alias: string; keystore: Buffer; password: Buffer; cert_sha256: string }

export interface Job {
  id: string;
  owner: string;
  state: State;
  source: string;
  attempts: number;
  cancel_requested: boolean;
  sign_attempts: number;
  exit_code: number | null;
  error: string | null;
  /** Unsigned files while SIGNING; signed ones once COMPLETED. */
  artifacts: (Artifact | SignedArtifact)[];
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
  id uuid PRIMARY KEY,
  owner text NOT NULL,
  state text NOT NULL CHECK (state IN
    ('QUEUED','BUILDING','SIGNING','COMPLETED','FAILED','CANCELLED','TIMED_OUT')),
  source text NOT NULL,
  attempts int NOT NULL DEFAULT 0,
  cancel_requested boolean NOT NULL DEFAULT false,
  exit_code int,
  error text,
  artifacts jsonb NOT NULL DEFAULT '[]',
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz
);
CREATE INDEX IF NOT EXISTS jobs_owner_created ON jobs (owner, created_at DESC);
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS sign_attempts int NOT NULL DEFAULT 0;
-- One key per user and package name, so that app updates install. Keystore and password are encrypted.
CREATE TABLE IF NOT EXISTS signing_keys (
  owner text NOT NULL,
  package text NOT NULL,
  alias text NOT NULL,
  keystore bytea NOT NULL,
  password bytea NOT NULL,
  cert_sha256 text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner, package)
);
`;

export class Store {
  readonly pool: pg.Pool;

  constructor(url: string) {
    this.pool = new pg.Pool({ connectionString: url, max: 10 });
    this.pool.on('error', (error) => console.error('postgres:', error.message));
  }

  async migrate(): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(727274)');
      await client.query(SCHEMA);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
  }

  /** Returns false when the owner already has too many unfinished jobs. */
  async create(id: string, owner: string, source: string, maxActive: number): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [owner]);
      const active = await this.activeCount(owner, client);
      if (active < maxActive) {
        await client.query(`INSERT INTO jobs (id, owner, state, source) VALUES ($1,$2,'QUEUED',$3)`, [id, owner, source]);
      }
      await client.query('COMMIT');
      return active < maxActive;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async activeCount(owner: string, db: pg.Pool | pg.PoolClient = this.pool): Promise<number> {
    const { rows } = await db.query(
      `SELECT count(*)::int AS n FROM jobs WHERE owner=$1 AND state IN ('QUEUED','BUILDING','SIGNING')`, [owner]);
    return rows[0].n;
  }

  async get(id: string): Promise<Job | undefined> {
    return (await this.pool.query('SELECT * FROM jobs WHERE id=$1', [id])).rows[0];
  }

  async list(owner: string): Promise<Job[]> {
    return (await this.pool.query('SELECT * FROM jobs WHERE owner=$1 ORDER BY created_at DESC LIMIT 20', [owner])).rows;
  }

  async unfinished(olderThanMs: number): Promise<Job[]> {
    return (await this.pool.query(
      `SELECT * FROM jobs WHERE state IN ('QUEUED','BUILDING','SIGNING')
        AND coalesce(started_at, created_at) < now() - make_interval(secs => $1)`, [olderThanMs / 1000])).rows;
  }

  /** Starts an attempt. The attempt number then fences later writes. */
  async claim(id: string, maxAttempts: number): Promise<Job | undefined> {
    return (await this.pool.query(
      `UPDATE jobs SET state='BUILDING', attempts=attempts+1, started_at=coalesce(started_at, now())
        WHERE id=$1 AND state IN ('QUEUED','BUILDING') AND attempts < $2 AND NOT cancel_requested
        RETURNING *`, [id, maxAttempts])).rows[0];
  }

  async finish(id: string, attempt: number, state: State,
    result: { exitCode?: number; error?: string; artifacts?: Artifact[] } = {}): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE jobs SET state=$3, exit_code=$4, error=$5, artifacts=$6, finished_at=now()
        WHERE id=$1 AND attempts=$2 AND state IN ('BUILDING','SIGNING')`,
      [id, attempt, state, result.exitCode ?? null, result.error ?? null, JSON.stringify(result.artifacts ?? [])]);
    return rowCount === 1;
  }

  /** Hands a built job to the signer. */
  async toSigning(id: string, attempt: number, unsigned: Artifact[]): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE jobs SET state='SIGNING', artifacts=$3
        WHERE id=$1 AND attempts=$2 AND state='BUILDING' AND NOT cancel_requested`,
      [id, attempt, JSON.stringify(unsigned)]);
    return rowCount === 1;
  }

  async claimSign(id: string, maxAttempts: number): Promise<Job | undefined> {
    return (await this.pool.query(
      `UPDATE jobs SET sign_attempts=sign_attempts+1
        WHERE id=$1 AND state='SIGNING' AND sign_attempts < $2 RETURNING *`, [id, maxAttempts])).rows[0];
  }

  /** COMPLETED, unless the owner asked to cancel in the meantime. */
  async complete(id: string, attempt: number, artifacts: SignedArtifact[]): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE jobs SET state='COMPLETED', exit_code=0, artifacts=$3, finished_at=now()
        WHERE id=$1 AND attempts=$2 AND state='SIGNING' AND NOT cancel_requested`,
      [id, attempt, JSON.stringify(artifacts)]);
    return rowCount === 1;
  }

  async getKey(owner: string, packageName: string): Promise<KeyRecord | undefined> {
    return (await this.pool.query('SELECT * FROM signing_keys WHERE owner=$1 AND package=$2', [owner, packageName])).rows[0];
  }

  /** Keeps the existing key if there is one: replacing it would break app updates. */
  async addKey(owner: string, packageName: string, key: KeyRecord): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `INSERT INTO signing_keys (owner, package, alias, keystore, password, cert_sha256)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
      [owner, packageName, key.alias, key.keystore, key.password, key.cert_sha256]);
    return rowCount === 1;
  }

  async listKeys(): Promise<{ owner: string; package: string; cert_sha256: string; created_at: Date }[]> {
    return (await this.pool.query('SELECT owner, package, cert_sha256, created_at FROM signing_keys ORDER BY 1, 2')).rows;
  }

  async requeue(id: string, attempt: number): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE jobs SET state='QUEUED' WHERE id=$1 AND attempts=$2 AND state='BUILDING'`, [id, attempt]);
    return rowCount === 1;
  }

  /** Ends a job that no worker owns. */
  async abandon(id: string, state: 'FAILED' | 'CANCELLED', error: string | null): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE jobs SET state=$2, error=$3, finished_at=now()
        WHERE id=$1 AND state IN ('QUEUED','BUILDING','SIGNING')`, [id, state, error]);
    return rowCount === 1;
  }

  async cancel(id: string): Promise<'cancelled' | 'requested' | 'finished'> {
    const queued = await this.pool.query(
      `UPDATE jobs SET state='CANCELLED', cancel_requested=true, finished_at=now()
        WHERE id=$1 AND state='QUEUED'`, [id]);
    if (queued.rowCount === 1) return 'cancelled';
    const running = await this.pool.query(
      `UPDATE jobs SET cancel_requested=true WHERE id=$1 AND state IN ('BUILDING','SIGNING')`, [id]);
    return running.rowCount === 1 ? 'requested' : 'finished';
  }

  close(): Promise<void> {
    return this.pool.end();
  }
}
