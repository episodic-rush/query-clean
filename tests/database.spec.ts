import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminToken, createClient, uniqueSuffix, type TestClient } from './utils/client';

describe('Migrations & queries (/_/migration, /_/query)', () => {
  let client: TestClient;
  let auth: string;
  const dbName = `test_${uniqueSuffix()}.sql`;
  const table = 'items';

  beforeAll(async () => {
    client = await createClient();
    auth = `Bearer ${await adminToken(client)}`;
  });
  afterAll(async () => { await client.close(); });

  it('POST /_/migration creates a table', async () => {
    const res = await client
      .post('/_/migration')
      .set('Authorization', auth)
      .send({
        db_name: dbName,
        query: `CREATE TABLE IF NOT EXISTS ${table} (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL UNIQUE,
          quantity INTEGER NOT NULL DEFAULT 0
        );`,
      });

    expect([200, 201]).toContain(res.status);
  });

  it('POST /_/query inserts a row', async () => {
    const res = await client
      .post('/_/query')
      .set('Authorization', auth)
      .send({
        db_name: dbName,
        query: `INSERT INTO ${table} (name, quantity) VALUES (:name, :quantity);`,
        params: { ':name': 'widget', ':quantity': 3 },
      });

    expect(res.status).toBe(200);
    expect(res.body.data[0].success).toBe(true);
    expect(typeof res.body.data[0].rowid).toBe('number');
  });

  it('POST /_/query selects the row back', async () => {
    const res = await client
      .post('/_/query')
      .set('Authorization', auth)
      .send({
        db_name: dbName,
        query: `SELECT name, quantity FROM ${table} WHERE name = :name;`,
        params: { ':name': 'widget' },
      });

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].name).toBe('widget');
    expect(res.body.data[0].quantity).toBe(3);
  });

  it('POST /_/query updates and deletes the row', async () => {
    const update = await client
      .post('/_/query')
      .set('Authorization', auth)
      .send({
        db_name: dbName,
        query: `UPDATE ${table} SET quantity = 42 WHERE name = 'widget';`,
      });
    expect(update.status).toBe(200);
    expect(update.body.data[0].success).toBe(true);

    const check = await client
      .post('/_/query')
      .set('Authorization', auth)
      .send({ db_name: dbName, query: `SELECT quantity FROM ${table} WHERE name = 'widget';` });
    expect(check.body.data[0].quantity).toBe(42);

    const del = await client
      .post('/_/query')
      .set('Authorization', auth)
      .send({ db_name: dbName, query: `DELETE FROM ${table} WHERE name = 'widget';` });
    expect(del.status).toBe(200);

    const after = await client
      .post('/_/query')
      .set('Authorization', auth)
      .send({ db_name: dbName, query: `SELECT COUNT(*) AS total FROM ${table};` });
    expect(after.body.data[0].total).toBe(0);
  });

  it('GET /_/query runs a read-only query via query string', async () => {
    const query = encodeURIComponent(`SELECT COUNT(*) AS total FROM ${table};`);
    const res = await client
      .get(`/_/query?db_name=${encodeURIComponent(dbName)}&query=${query}`)
      .set('Authorization', auth);

    expect(res.status).toBe(200);
    expect(typeof res.body.data[0].total).toBe('number');
  });

  it('GET /_/query refuses a write statement', async () => {
    const query = encodeURIComponent(`DELETE FROM ${table};`);
    const res = await client
      .get(`/_/query?db_name=${encodeURIComponent(dbName)}&query=${query}`)
      .set('Authorization', auth);

    expect(res.status).toBe(400);
  });

  it('POST /_/query rejects invalid SQL with 400', async () => {
    const res = await client
      .post('/_/query')
      .set('Authorization', auth)
      .send({ db_name: dbName, query: 'SELECT * FROM table_that_does_not_exist;' });

    expect(res.status).toBe(400);
  });

  it('POST /_/query and /_/migration require authentication', async () => {
    const query = await client
      .post('/_/query')
      .send({ db_name: dbName, query: `SELECT 1;` });
    expect(query.status).toBe(401);

    const migration = await client
      .post('/_/migration')
      .send({ db_name: dbName, query: 'CREATE TABLE nope (id INTEGER);' });
    expect(migration.status).toBe(401);
  });
});
