import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createClient, type TestClient } from './utils/client';

describe('Server health & routing', () => {
  let client: TestClient;

  beforeAll(async () => { client = await createClient(); });
  afterAll(async () => { await client.close(); });

  it('GET /_/healthcheck returns 200 OK', async () => {
    const res = await client.get('/_/healthcheck');

    expect(res.status).toBe(200);
    expect(res.text).toContain('OK');
  });

  it('GET an unknown management route returns 404', async () => {
    const res = await client.get('/_/definitely-not-a-route');

    expect(res.status).toBe(404);
  });

  it('GET /_/user without an Authorization header returns 401', async () => {
    const res = await client.get('/_/user');

    expect(res.status).toBe(401);
  });

  it('GET /_/user with a malformed bearer token returns 401', async () => {
    const res = await client.get('/_/user').set('Authorization', 'Bearer not-a-jwt');

    expect(res.status).toBe(401);
  });
});
