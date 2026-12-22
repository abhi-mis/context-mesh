import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PGlite, type Transaction } from '@electric-sql/pglite';

const MIGRATIONS = resolve(import.meta.dirname, '../../supabase/migrations');

/**
 * What a Supabase database contains before our migrations, including the generous default
 * privileges of existing projects, which the migrations have to take back.
 */
const PLATFORM = `
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
grant usage on schema public to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
create schema auth;
grant usage on schema auth to anon, authenticated, service_role;
create table auth.users (id uuid primary key, raw_user_meta_data jsonb not null default '{}');
create table auth.identities (
  user_id uuid not null references auth.users on delete cascade, provider text not null,
  identity_data jsonb not null);
create function auth.uid() returns uuid language sql stable as $$
  select (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid
$$;
`;

interface Signature {
  readonly names: readonly string[] | null;
  readonly types: readonly string[];
  readonly set: boolean;
  readonly result: string;
}

/**
 * Real Postgres (compiled to WebAssembly) behind the two parts of Supabase's HTTP interface that
 * ContextMesh uses: signing in, and calling functions. The security rules under test are therefore
 * the real ones; only the servers in front of the database are imitated.
 */
export class FakeSupabase {
  /** Set to make requests fail as if the network were down. */
  offline = false;
  /** Called before each function call, to let something else happen at that moment. */
  before: ((name: string) => void | Promise<void>) | null = null;
  requests = 0;
  /** What a new project still lacks. */
  hasDatabase = true;
  hasGitHub = true;

  // Plain fields only: Node.js also runs this file directly, for the IDE suite.
  private readonly db: PGlite;

  private constructor(db: PGlite) {
    this.db = db;
  }

  static async start(): Promise<FakeSupabase> {
    const db = new PGlite();
    await db.exec(PLATFORM);
    for (const file of readdirSync(MIGRATIONS).sort()) {
      await db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
    }
    return new FakeSupabase(db);
  }

  close(): Promise<void> {
    return this.db.close();
  }

  /** Adds a user. The returned id is also the code that signs them in. */
  async addUser(name: string): Promise<string> {
    const id = crypto.randomUUID();
    await this.db.query('insert into auth.users values ($1, $2)', [
      id,
      JSON.stringify({ user_name: name }),
    ]);
    await this.db.query("insert into auth.identities values ($1, 'github', $2)", [
      id,
      JSON.stringify({ user_name: name }),
    ]);
    return id;
  }

  /** Runs `work` with the privileges the REST API would use. Null is an anonymous caller. */
  as<T>(user: string | null, work: (tx: Transaction) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      const claims = user === null ? '' : JSON.stringify({ sub: user });
      await tx.query("select set_config('request.jwt.claims', $1, true)", [claims]);
      await tx.exec(`set local role ${user === null ? 'anon' : 'authenticated'}`);
      return work(tx);
    });
  }

  /** One statement as `user`; resolves to its rows. */
  async query(user: string | null, sql: string, params: unknown[] = []): Promise<unknown[]> {
    return this.as(user, async (tx) => (await tx.query(sql, params)).rows);
  }

  /** One statement as the database administrator. */
  async admin(sql: string, params: unknown[] = []): Promise<unknown[]> {
    return (await this.db.query(sql, params)).rows;
  }

  async rpc(user: string | null, name: string, args: Record<string, unknown> = {}) {
    const signature = await this.#signature(name);
    const inputs = Object.keys(args).map((arg) => {
      const type = signature.types[signature.names?.indexOf(arg) ?? -1];
      if (type === undefined) throw new Error(`${name} has no parameter ${arg}`);
      const value = `$1::jsonb -> '${arg}'`;
      if (type === 'jsonb') return `${arg} => ${value}`;
      if (type.endsWith('[]')) {
        return `${arg} => case when jsonb_typeof(${value}) = 'array'
          then array(select jsonb_array_elements_text(${value}))::${type} end`;
      }
      return `${arg} => ($1::jsonb ->> '${arg}')::${type}`;
    });
    const rows = await this.query(
      user,
      `select to_jsonb(r) as value from public.${name}(${inputs.join(', ')}) as r
       where $1::jsonb is not null`,
      [JSON.stringify(args)],
    );
    const values = rows.map((row) => (row as { value: unknown }).value);
    if (signature.set) return values;
    return signature.result === 'void' ? null : values[0];
  }

  /** Pass as `fetch` to a Supabase client. */
  readonly fetch: typeof globalThis.fetch = async (input, init) => {
    this.requests += 1;
    if (this.offline) throw new TypeError('fetch failed');
    const request = new Request(input, init);
    const { pathname, searchParams } = new URL(request.url);
    const text = await request.text();
    const body = (text === '' ? {} : JSON.parse(text)) as Record<string, unknown>;

    if (pathname === '/auth/v1/token') {
      const pkce = searchParams.get('grant_type') === 'pkce';
      if (pkce && !body['code_verifier']) return json(400, { msg: 'code verifier missing' });
      return this.#session(String(pkce ? body['auth_code'] : body['refresh_token']));
    }
    if (pathname === '/auth/v1/settings') {
      return request.headers.get('apikey') === 'sb_publishable_wrong'
        ? json(401, { message: 'Invalid API key' })
        : json(200, { external: { github: this.hasGitHub } });
    }
    if (pathname === '/auth/v1/logout') return new Response(null, { status: 204 });

    const rpc = /^\/rest\/v1\/rpc\/(\w+)$/.exec(pathname)?.[1];
    if (rpc === undefined) return json(404, { message: 'not found' });
    if (!this.hasDatabase) return json(404, { code: 'PGRST202', message: 'no function' });
    await this.before?.(rpc);
    try {
      return json(200, (await this.rpc(userOf(request), rpc, body)) ?? null);
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? String(error.code) : 'XX000';
      return json(400, { code, message: error instanceof Error ? error.message : '' });
    }
  };

  async #session(id: string): Promise<Response> {
    const [user] = (await this.admin('select * from auth.users where id::text = $1', [id])) as {
      raw_user_meta_data: object;
    }[];
    if (!user) return json(400, { error_code: 'bad_code', msg: 'invalid code' });
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const expires = Math.floor(Date.now() / 1000) + 3600;
    return json(200, {
      access_token: `${encode({ alg: 'none' })}.${encode({ sub: id, exp: expires })}.x`,
      token_type: 'bearer',
      expires_in: 3600,
      expires_at: expires,
      refresh_token: id,
      user: { id, aud: 'authenticated', user_metadata: user.raw_user_meta_data },
    });
  }

  async #signature(name: string): Promise<Signature> {
    const [found] = await this.admin(
      `select proargnames[1:pronargs] as names,
              array(select format_type(t, null) from unnest(proargtypes) t) as types,
              proretset as set, prorettype::regtype::text as result
       from pg_proc where pronamespace = 'public'::regnamespace and proname = $1`,
      [name],
    );
    if (!found) throw new Error(`No function ${name}`);
    return found as Signature;
  }
}

function userOf(request: Request): string | null {
  const payload = request.headers.get('authorization')?.split('.')[1];
  if (payload === undefined) return null;
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as { sub?: string };
  return claims.sub ?? null;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
