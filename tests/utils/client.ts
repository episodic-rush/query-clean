import { spawn, ChildProcess } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import request from 'supertest';

export interface TestClient {
  post(path: string): request.Test;
  get(path: string): request.Test;
  patch(path: string): request.Test;
  put(path: string): request.Test;
  delete(path: string): request.Test;
  close(): Promise<void>;
}

/** Root of the cargo workspace. */
const REPO_ROOT = resolve(__dirname, '..', '..');

/** Credentials of the seeded admin user. Overridable so the same suite can run
 *  against a deployed instance that was booted with different values. */
export const ADMIN_EMAIL =
  process.env.TEST_ADMIN_EMAIL ?? process.env.QUERY_SERVER_ADMIN_EMAIL ?? 'admin';
export const ADMIN_PASSWORD =
  process.env.TEST_ADMIN_PASSWORD ?? process.env.QUERY_SERVER_ADMIN_PASSWORD ?? 'admin';

/**
 * query-server answers with a JSON payload but without a `Content-Type`
 * header, so superagent's content negotiation leaves `res.body` empty. This
 * parser always buffers the payload, exposes it as `res.text` and decodes it
 * as JSON whenever it looks like JSON. Applied in both modes so the tests see
 * the same shape locally and against a deployment (where a load balancer may
 * or may not add the header).
 */
function withJsonParser(t: request.Test): request.Test {
  return t.buffer(true).parse((res, done) => {
    let text = '';
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => { text += chunk; });
    res.on('end', () => {
      (res as unknown as { text: string }).text = text;
      const trimmed = text.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          done(null, JSON.parse(trimmed));
          return;
        } catch {
          /* fall through to the raw text */
        }
      }
      done(null, {});
    });
  });
}

// Deployed mode: hit a real URL over HTTP
class RemoteClient implements TestClient {
  constructor(private baseUrl: string) {}
  post(path: string) { return withJsonParser(request(this.baseUrl).post(path)); }
  get(path: string) { return withJsonParser(request(this.baseUrl).get(path)); }
  patch(path: string) { return withJsonParser(request(this.baseUrl).patch(path)); }
  put(path: string) { return withJsonParser(request(this.baseUrl).put(path)); }
  delete(path: string) { return withJsonParser(request(this.baseUrl).delete(path)); }
  async close() {}
}

/** Ask the OS for a free TCP port. */
function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', rej);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => res(port));
    });
  });
}

/**
 * Discover a system OpenSSL. Used as a fallback because the crate vendors
 * OpenSSL by default, and building it from source needs perl modules
 * (IPC::Cmd) that are missing on some CI images.
 *
 * pkg-config is tried first, then a plain filesystem probe: many images ship
 * the OpenSSL headers and shared objects but no `openssl.pc`, in which case
 * openssl-sys only needs OPENSSL_LIB_DIR / OPENSSL_INCLUDE_DIR.
 */
function systemOpensslEnv(): Record<string, string> | undefined {
  for (const mod of ['openssl', 'openssl11', 'openssl3']) {
    try {
      const libDir = execFileSync('pkg-config', ['--variable=libdir', mod], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      const includeDir = execFileSync('pkg-config', ['--variable=includedir', mod], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (libDir && includeDir) {
        return {
          OPENSSL_NO_VENDOR: '1',
          OPENSSL_LIB_DIR: libDir,
          OPENSSL_INCLUDE_DIR: includeDir,
        };
      }
    } catch {
      /* try the next module name */
    }
  }

  // pkg-config knows nothing about OpenSSL: look for the libraries/headers.
  const libDir = [
    '/usr/lib64',
    '/usr/lib/x86_64-linux-gnu',
    '/usr/lib/aarch64-linux-gnu',
    '/usr/lib',
    '/opt/homebrew/opt/openssl/lib',
    '/usr/local/opt/openssl/lib',
  ].find((d) => existsSync(join(d, 'libssl.so')) || existsSync(join(d, 'libssl.dylib')));

  const includeDir = [
    '/usr/include',
    '/opt/homebrew/opt/openssl/include',
    '/usr/local/opt/openssl/include',
  ].find((d) => existsSync(join(d, 'openssl', 'ssl.h')));

  if (libDir && includeDir) {
    return {
      OPENSSL_NO_VENDOR: '1',
      OPENSSL_LIB_DIR: libDir,
      OPENSSL_INCLUDE_DIR: includeDir,
    };
  }

  return undefined;
}

/** Locate the query-server binary, compiling it once if necessary. */
function serverBinary(): string {
  const candidates = [
    join(REPO_ROOT, 'target', 'release', 'query-server'),
    join(REPO_ROOT, 'target', 'debug', 'query-server'),
  ];
  for (const c of candidates) if (existsSync(c)) return c;

  // Not compiled yet: build it. Prefer linking against a system OpenSSL (fast,
  // and it skips the perl toolchain the vendored build needs); fall back to the
  // crate default, which vendors and compiles OpenSSL from source.
  const systemSsl = systemOpensslEnv();
  const attempts: Array<Record<string, string>> = systemSsl ? [systemSsl, {}] : [{}];

  let lastError: unknown;
  for (const extraEnv of attempts) {
    try {
      console.log('[test] Building query-server (this happens once)...');
      execFileSync('cargo', ['build', '--package', 'query-server'], {
        cwd: REPO_ROOT,
        stdio: 'inherit',
        env: { ...process.env, ...extraEnv },
      });
      lastError = undefined;
      break;
    } catch (err) {
      lastError = err;
    }
  }
  if (lastError) throw lastError;

  for (const c of candidates) if (existsSync(c)) return c;
  throw new Error('query-server binary not found after `cargo build`');
}

// Local mode: boot the real query-server in a child process, backed by a
// throw-away SQLite directory so nothing outside the temp dir is touched.
class LocalClient implements TestClient {
  private proc?: ChildProcess;
  private baseUrl = '';
  private dbsPath = '';
  private logs: string[] = [];

  async init() {
    const bin = serverBinary();
    const port = await freePort();
    this.dbsPath = mkdtempSync(join(tmpdir(), 'query-test-dbs-'));
    this.baseUrl = `http://127.0.0.1:${port}`;

    this.proc = spawn(bin, {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        QUERY_SERVER_PORT: String(port),
        QUERY_SERVER_DBS_PATH: this.dbsPath,
        // Deterministic secret + admin credentials for the seeded config DB.
        QUERY_SERVER_TOKEN_SECRET: 'test_token_secret_for_integration_tests',
        QUERY_SERVER_ADMIN_EMAIL: ADMIN_EMAIL,
        QUERY_SERVER_ADMIN_PASSWORD: ADMIN_PASSWORD,
        // Serve the management API only (no app/proxy fallback routing).
        QUERY_SERVER_APP: 'false',
        QUERY_SERVER_PROXY: 'false',
        RUST_LOG: 'error',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const record = (buf: Buffer) => {
      this.logs.push(buf.toString());
      if (this.logs.length > 200) this.logs.shift();
    };
    this.proc.stdout?.on('data', record);
    this.proc.stderr?.on('data', record);

    let exited: string | undefined;
    this.proc.on('exit', (code, signal) => {
      exited = `query-server exited early (code=${code} signal=${signal})`;
    });

    // Wait until the healthcheck endpoint answers.
    const deadline = Date.now() + 60_000;
    for (;;) {
      if (exited) throw new Error(`${exited}\n${this.logs.join('')}`);
      try {
        const res = await fetch(`${this.baseUrl}/_/healthcheck`);
        if (res.ok) break;
      } catch {
        /* not listening yet */
      }
      if (Date.now() > deadline) {
        throw new Error(`query-server did not become ready\n${this.logs.join('')}`);
      }
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  post(path: string) { return withJsonParser(request(this.baseUrl).post(path)); }
  get(path: string) { return withJsonParser(request(this.baseUrl).get(path)); }
  patch(path: string) { return withJsonParser(request(this.baseUrl).patch(path)); }
  put(path: string) { return withJsonParser(request(this.baseUrl).put(path)); }
  delete(path: string) { return withJsonParser(request(this.baseUrl).delete(path)); }

  async close() {
    if (this.proc && this.proc.exitCode === null) {
      const done = new Promise<void>((r) => this.proc?.once('exit', () => r()));
      this.proc.kill('SIGKILL');
      await done;
    }
    if (this.dbsPath) {
      try { rmSync(this.dbsPath, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

export async function createClient(): Promise<TestClient> {
  const appUrl = process.env.APP_URL;
  if (appUrl) {
    console.log(`[test] Running against deployed app: ${appUrl}`);
    return new RemoteClient(appUrl.replace(/\/$/, ''));
  }
  console.log('[test] Running locally with in-memory mocks');
  const client = new LocalClient();
  await client.init();
  return client;
}

/** Exchange the admin credentials for a bearer token. */
export async function adminToken(client: TestClient): Promise<string> {
  const res = await client
    .post('/_/user/token/value')
    .send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD });

  const token = res.body?.data?.[0]?.token;
  if (!token) {
    throw new Error(
      `Could not obtain admin token (status ${res.status}). ` +
        'Set TEST_ADMIN_EMAIL / TEST_ADMIN_PASSWORD to match the deployment.',
    );
  }
  return token;
}

/** Unique suffix so repeated runs never collide on a real database. */
export function uniqueSuffix(): string {
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}
