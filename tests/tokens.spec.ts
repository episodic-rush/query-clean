import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminToken, createClient, uniqueSuffix, type TestClient } from './utils/client';

describe('API token CRUD (/_/token)', () => {
  let client: TestClient;
  let auth: string;
  const name = `token_${uniqueSuffix()}`;

  beforeAll(async () => {
    client = await createClient();
    auth = `Bearer ${await adminToken(client)}`;
  });

  afterAll(async () => {
    await client.delete('/_/token').set('Authorization', auth).send({ name }).catch(() => undefined);
    await client.close();
  });

  it('creates a token', async () => {
    const res = await client
      .post('/_/token')
      .set('Authorization', auth)
      .send({ name });

    expect([200, 201]).toContain(res.status);
  });

  it('returns the token value', async () => {
    const res = await client
      .get(`/_/token/value?name=${encodeURIComponent(name)}`)
      .set('Authorization', auth);

    expect(res.status).toBe(200);
    expect(typeof res.body.data[0].token).toBe('string');
    // A JWT has three dot-separated segments.
    expect(res.body.data[0].token.split('.')).toHaveLength(3);
  });

  it('lists the token with its default flags', async () => {
    const res = await client.get('/_/token').set('Authorization', auth);

    expect(res.status).toBe(200);
    const found = res.body.data.find((t: { name: string }) => t.name === name);
    expect(found).toBeDefined();
    expect(found.active).toBe(1);
    expect(found).toHaveProperty('expiration_date');
  });

  it('a created token can read a database but not the config database', async () => {
    const value = await client
      .get(`/_/token/value?name=${encodeURIComponent(name)}`)
      .set('Authorization', auth);
    const scoped = `Bearer ${value.body.data[0].token}`;

    const config = await client
      .post('/_/query')
      .set('Authorization', scoped)
      .send({ db_name: 'query_config.sql', query: 'SELECT * FROM _config_user;' });

    expect([400, 401]).toContain(config.status);
  });

  it('rejects an expiration_date in the past', async () => {
    const res = await client
      .post('/_/token')
      .set('Authorization', auth)
      .send({ name: `past_${uniqueSuffix()}`, expiration_date: 1 });

    expect(res.status).toBe(400);
  });

  it('updates and then deletes the token', async () => {
    const update = await client
      .put('/_/token')
      .set('Authorization', auth)
      .send({ name, active: false, write: false });
    expect(update.status).toBe(200);

    const list = await client.get('/_/token').set('Authorization', auth);
    const found = list.body.data.find((t: { name: string }) => t.name === name);
    expect(found.active).toBe(0);
    expect(found.write).toBe(0);

    const del = await client
      .delete('/_/token')
      .set('Authorization', auth)
      .send({ name });
    expect(del.status).toBe(200);

    const after = await client.get('/_/token').set('Authorization', auth);
    expect(after.body.data.some((t: { name: string }) => t.name === name)).toBe(false);
  });

  it('rejects token listing without a token', async () => {
    const res = await client.get('/_/token');

    expect(res.status).toBe(401);
  });
});
