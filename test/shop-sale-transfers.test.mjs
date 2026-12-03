import assert from 'node:assert/strict';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { migrationSql, up } from '../src/migrations/264_shop_sale_transfers.js';
import { createSaleTransfer, listSaleTransfers, listSaleTransferShops, updateSaleTransfer, updateSaleTransferMilestone } from '../src/services/shopSaleTransfer.service.js';
import { plotModel } from '../src/models/Plot.model.js';

const admin = { id: 1, role: 'admin', organization_id: 1, name: 'Accounts Admin' };
const siteUser = { id: 2, role: 'sub_admin', organization_id: 1, name: 'Assigned Staff' };

async function setup(t) {
  const pg = new PGlite();
  t.after(() => pg.close());
  await pg.exec(`
    CREATE TABLE app_schema_migrations (version text PRIMARY KEY);
    CREATE TABLE sites (id int PRIMARY KEY, organization_id int, name text, project_profile jsonb);
    CREATE TABLE users (id int PRIMARY KEY, name text);
    CREATE TABLE user_sites (user_id int, site_id int);
    CREATE TABLE plots (id int PRIMARY KEY, site_id int, plot_no text, block text, sale_price numeric(16, 2),
      unit_type text, status text, buyer_name text, booking_date date, plot_size numeric, unit_details jsonb, plot_tag text,
      created_by int, updated_at timestamp DEFAULT now());
    INSERT INTO sites VALUES (1, 1, 'Naya Baazar', '{"promoter_name":"Sample Company"}'), (2, 2, 'Other organization', '{}');
    INSERT INTO users VALUES (1, 'Accounts Admin'), (2, 'Assigned Staff');
    INSERT INTO user_sites VALUES (2, 1);
    INSERT INTO plots (id, site_id, plot_no, sale_price, unit_type, status, buyer_name, booking_date, plot_size, unit_details, created_by) VALUES
      (1, 1, 'A-12', 825000, 'shop', 'BOOKED', 'Existing Allottee', '2026-11-10', 144,
        '{"floor":"Ground","dimensions_ft":"12 ft × 12 ft","allotment_no":"AL-2","agreement_date":"2026-11-10"}', 1),
      (2, 1, 'A-12', 900000, 'shop', 'BOOKED', 'New Allottee', NULL, 144, '{}', 1),
      (3, 1, 'B-2', 0, 'plot', 'RESALE', 'Plot Owner', NULL, 130, '{}', 1),
      (4, 2, 'D-1', 0, 'shop', 'RESALE', 'Other Site Owner', NULL, 130, '{}', 1),
      (5, 1, 'A-16', 0, 'shop', 'RESALE', 'Earlier Resale Owner', NULL, 130, '{}', 1);
  `);
  const query = (sql, values) => sql === migrationSql ? pg.exec(sql) : pg.query(sql, values);
  const db = { query, connect: async () => ({ query, release() {} }) };
  assert.equal(await up(db), true);
  assert.equal(await up(db), false);
  return { db, pg };
}

test('RESALE shop transfer keeps exact booking, revision history and milestone dates', async t => {
  const { db, pg } = await setup(t);
  const before = await listSaleTransfers(admin, 1, db);
  assert.equal(before.eligible, false);
  assert.deepEqual(before.transfers, []);
  await assert.rejects(createSaleTransfer(admin, 1, { details: {} }, db), { statusCode: 409 });

  await plotModel.update(1, { status: 'RESALE' }, db, { actorId: admin.id });
  const { eligible, defaults } = await listSaleTransfers(siteUser, 1, db);
  assert.equal(eligible, true);
  assert.equal(defaults.details.transferor.name, 'Existing Allottee');
  assert.equal(defaults.details.prior_agreement_date, '2026-11-10');
  assert.equal(defaults.shop.allotment_no, 'AL-2');
  assert.equal(defaults.shop.sale_price, '825000.00');
  const booking = (await pg.query('SELECT * FROM plots WHERE id = 1')).rows[0];

  const draft = await createSaleTransfer(admin, 1, { details: {} }, db);
  assert.equal(draft.revision, 1);
  assert.equal(draft.timeline[0].actor_name, 'Accounts Admin');
  assert.deepEqual(draft.timeline.map(event => event.action), ['RESALE_RECORDED', 'TRANSFER_CREATED']);
  await assert.rejects(createSaleTransfer(admin, 1, { details: {} }, db), { statusCode: 409 });

  const edited = await updateSaleTransfer(admin, 1, draft.id, {
    revision: 1,
    details: { transferee: { name: 'Incoming Allottee' }, consideration: '210000', paid_to_transferor: '125000.75' },
  }, db);
  assert.equal(edited.details.consideration, '210000.00');
  assert.equal(edited.details.paid_to_transferor, '125000.75');
  assert.equal(edited.details.transferor.name, 'Existing Allottee');
  assert.equal(edited.revision, 2);
  await assert.rejects(updateSaleTransfer(admin, 1, draft.id, { revision: 1, details: {} }, db), { statusCode: 409 });
  await assert.rejects(updateSaleTransferMilestone(admin, 1, draft.id, 'DOCUMENTS_VERIFIED', {
    revision: 2, due_date: '2026-02-30',
  }, db), { statusCode: 400 });

  const tracked = await updateSaleTransferMilestone(siteUser, 1, draft.id, 'DOCUMENTS_VERIFIED', {
    revision: 2, due_date: '2026-12-12', completed_date: '2026-12-10', notes: 'Signed originals checked',
  }, db);
  assert.equal(tracked.revision, 3);
  assert.equal(tracked.milestones.length, 5);
  assert.equal(tracked.milestones[1].completed_date, '2026-12-10');
  assert.equal(tracked.timeline.at(-1).actor_name, 'Assigned Staff');
  assert.equal(tracked.timeline.at(-1).due_date, '2026-12-12');
  assert.deepEqual((await pg.query('SELECT * FROM plots WHERE id = 1')).rows[0], booking);

  await pg.query("UPDATE plots SET status = 'TRANSFERRED' WHERE id = 1");
  await pg.query("UPDATE plots SET status = 'RESALE' WHERE id = 2");
  const original = await listSaleTransfers(admin, 1, db);
  assert.equal(original.eligible, false);
  assert.equal(original.transfers[0].revision, 3);
  await assert.rejects(updateSaleTransfer(admin, 1, draft.id, { revision: 3, details: {} }, db), { statusCode: 409 });
  await assert.rejects(updateSaleTransfer(admin, 2, draft.id, { revision: 3, details: {} }, db), { statusCode: 404 });
  assert.deepEqual((await listSaleTransfers(admin, 2, db)).transfers, []);
});

test('unrelated sites and plots cannot create cases, and legacy resale dates are not assumed', async t => {
  const { db } = await setup(t);
  await assert.rejects(listSaleTransfers(admin, 4, db), { statusCode: 404 });
  await assert.rejects(listSaleTransfers({ ...siteUser, id: 3 }, 1, db), { statusCode: 404 });
  assert.deepEqual(await listSaleTransfers(admin, 3, db), { eligible: false, defaults: null, transfers: [] });
  await assert.rejects(createSaleTransfer(admin, 3, { details: {} }, db), { statusCode: 409 });
  const legacy = await createSaleTransfer(admin, 5, { details: {} }, db);
  assert.equal(legacy.timeline[0].actor_name, '');
  assert.match(legacy.timeline[0].notes, /already marked RESALE/);
});

test('studio lists eligible shops and saved transfer history by exact booking and assigned project', async t => {
  const { db, pg } = await setup(t);
  await pg.query("INSERT INTO sites VALUES (3, 1, 'Project without resales', '{}')");
  assert.deepEqual(await listSaleTransferShops(admin, 3, db), { shops: [] });
  await assert.rejects(listSaleTransferShops(admin, 'invalid', db), { statusCode: 400 });
  await assert.rejects(listSaleTransferShops(admin, 2, db), { statusCode: 404 });
  await assert.rejects(listSaleTransferShops(siteUser, 3, db), { statusCode: 404 });

  assert.deepEqual((await listSaleTransferShops(siteUser, 1, db)).shops.map(shop => shop.id), [5]);
  await pg.query("UPDATE plots SET status = 'RESALE' WHERE id = 1");
  const draft = await createSaleTransfer(admin, 1, { details: {} }, db);
  await updateSaleTransferMilestone(admin, 1, draft.id, 'COMPLETED', {
    revision: 1, completed_date: '2026-12-03',
  }, db);
  await pg.query("UPDATE plots SET status = 'TRANSFERRED', plot_tag = 'OLD' WHERE id = 1");
  await pg.query("UPDATE plots SET status = 'RESALE' WHERE id = 2");

  const { shops } = await listSaleTransferShops(siteUser, 1, db);
  assert.deepEqual(shops.map(shop => shop.id), [1, 2, 5]);
  assert.equal(shops[0].plot_no, shops[1].plot_no);
  assert.equal(shops[0].transfer_id, draft.id);
  assert.equal(shops[0].status, 'TRANSFERRED');
  assert.equal(shops[0].plot_tag, 'OLD');
  assert.equal(shops[0].completed_date, '2026-12-03');
  assert.equal(shops[0].unit_details.floor, 'Ground');
  assert.equal(shops[1].transfer_id, null);
  assert.equal(shops[1].completed_date, null);
});
