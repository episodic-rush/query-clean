import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_EMAIL, ADMIN_PASSWORD, adminToken, createClient, type TestClient } from './utils/client';

describe('Auth flow', () => {
  let client: TestClient;
  let token: string;

  beforeAll(async () => {
    client = await createClient();
    token = await adminToken(client);
  });
  afterAll(async () => { await client.close(); });

  it('POST /_/user/token/value exchanges credentials for a token', async () => {
    const res = await client
      .post('/_/user/token/value')
      .send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD });

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(typeof res.body.data[0].token).toBe('string');
    expect(res.body.data[0].token.length).toBeGreaterThan(0);
  });

  it('POST /_/user/token/value with a wrong password is rejected', async () => {
    const res = await client
      .post('/_/user/token/value')
      .send({ email: ADMIN_EMAIL, password: `wrong_${Date.now()}` });

    expect([400, 401]).toContain(res.status);
  });

  it('the admin token grants access to the protected user list', async () => {
    const res = await client.get('/_/user').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(res.body.data.length).toBeGreaterThan(0);
    expect(res.body.data[0]).toHaveProperty('email');
  });

  it('GET /_/user/token requires the Authorization header', async () => {
    const withAuth = await client.get('/_/user/token').set('Authorization', `Bearer ${token}`);
    const without = await client.get('/_/user/token');

    expect(withAuth.status).toBe(200);
    expect(Array.isArray(withAuth.body.data)).toBe(true);
    expect(without.status).toBe(401);
  });
});
