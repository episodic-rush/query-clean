import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminToken, createClient, uniqueSuffix, type TestClient } from './utils/client';

describe('User CRUD (/_/user)', () => {
  let client: TestClient;
  let auth: string;
  const email = `user_${uniqueSuffix()}@test.local`;
  const password = 'secret123';

  beforeAll(async () => {
    client = await createClient();
    auth = `Bearer ${await adminToken(client)}`;
  });

  afterAll(async () => {
    // Best-effort cleanup so repeated runs stay clean on a real deployment.
    try {
      await client.delete('/_/user').set('Authorization', auth).send({ email });
    } catch { /* ignore */ }
    await client.close();
  });

  it('creates a user', async () => {
    const res = await client
      .post('/_/user')
      .set('Authorization', auth)
      .send({ email, password });

    expect([200, 201]).toContain(res.status);
  });

  it('lists the created user without leaking the password', async () => {
    const res = await client.get('/_/user').set('Authorization', auth);

    expect(res.status).toBe(200);
    const found = res.body.data.find((u: { email: string }) => u.email === email);
    expect(found).toBeDefined();
    expect(found).toHaveProperty('uuid');
    expect(typeof found.uuid).toBe('string');
    // The password must be stored hashed, never in clear text.
    expect(found.password).not.toBe(password);
    expect(found.password).toMatch(/^\$argon2/);
  });

  it('the new user can authenticate with its own credentials', async () => {
    const res = await client
      .post('/_/user/token/value')
      .send({ email, password });

    expect(res.status).toBe(200);
    expect(typeof res.body.data[0].token).toBe('string');
    expect(res.body.data[0].token.split('.')).toHaveLength(3);
  });

  it('a token issued to the user is accepted on a protected route', async () => {
    const login = await client
      .post('/_/user/token/value')
      .send({ email, password });
    const userAuth = `Bearer ${login.body.data[0].token}`;

    const res = await client.get('/_/user').set('Authorization', userAuth);

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.data)).toBe(true);
  });

  it('updates the user password and invalidates the old one', async () => {
    const newPassword = 'secret456';

    const res = await client
      .put('/_/user')
      .set('Authorization', auth)
      .send({ email, new_password: newPassword });
    expect(res.status).toBe(200);

    const login = await client
      .post('/_/user/token/value')
      .send({ email, password: newPassword });
    expect(login.status).toBe(200);
    expect(typeof login.body.data[0].token).toBe('string');

    const stale = await client
      .post('/_/user/token/value')
      .send({ email, password });
    expect([400, 401]).toContain(stale.status);
  });

  it('deletes the user', async () => {
    const res = await client
      .delete('/_/user')
      .set('Authorization', auth)
      .send({ email });

    expect(res.status).toBe(200);

    const list = await client.get('/_/user').set('Authorization', auth);
    expect(list.status).toBe(200);
    expect(list.body.data.some((u: { email: string }) => u.email === email)).toBe(false);
  });

  it('a deleted user can no longer authenticate', async () => {
    const res = await client
      .post('/_/user/token/value')
      .send({ email, password: 'secret456' });

    expect([400, 401]).toContain(res.status);
  });

  it('rejects user creation without a token', async () => {
    const res = await client
      .post('/_/user')
      .send({ email: `nope_${uniqueSuffix()}@test.local`, password });

    expect(res.status).toBe(401);
  });

  it('rejects a user payload that is missing required fields', async () => {
    const res = await client
      .post('/_/user')
      .set('Authorization', auth)
      .send({ email: `incomplete_${uniqueSuffix()}@test.local` });

    expect([400, 422, 500]).toContain(res.status);
  });
});
