import assert from 'node:assert/strict';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { up, VERSION } from '../src/migrations/260_shop_agreement_prints.js';
import { agreementPrintFileUrl, listAgreementPrints, recordAgreementPrint } from '../src/services/shopAgreementPrint.service.js';

test('Agreement prints: each print saves its copy and takes the shop’s next number; access follows the shop’s site', async () => {
  const db = new PGlite();
  const admin = { id: 1, role: 'admin', organization_id: 1, name: 'Kuldeep' };
  const ravi = { id: 5, role: 'sub_admin', organization_id: 1, name: 'Ravi' };
  const outsider = { id: 7, role: 'sub_admin', organization_id: 1, name: 'Outsider' };
  const foreignAdmin = { id: 9, role: 'admin', organization_id: 2, name: 'Other org' };
  const pdf = { buffer: Buffer.from('%PDF-1.7\nagreement') };
  const stored = [], discarded = [];
  const store = async (bytes, shop) => { stored.push([shop.id, bytes.length]); return `shop_agreements/${stored.length}.pdf`; };
  const discard = async key => { discarded.push(key); };
  const print = (actor, plotId, body = {}, file = pdf, storeFile = store) => recordAgreementPrint(actor, plotId,
    { agreement_type: 'with-payment', agreement_no: 'NB-AGR-1250', allottee_name: 'MINTU', ...body }, file, db, storeFile, discard);
  const rejects = (promise, statusCode) => assert.rejects(promise, error => error.statusCode === statusCode);
  try {
    await db.exec(`CREATE TABLE sites(id int PRIMARY KEY, organization_id int);
      CREATE TABLE plots(id int PRIMARY KEY, site_id int, plot_no text);
      CREATE TABLE user_sites(user_id int, site_id int);
      CREATE TABLE app_schema_migrations(version varchar(160) PRIMARY KEY);
      INSERT INTO sites VALUES (7, 1), (8, 1), (20, 2);
      INSERT INTO plots VALUES (1250, 7, '1'), (1251, 7, '2'), (1300, 8, '9'), (2000, 20, '1');
      INSERT INTO user_sites VALUES (5, 7), (7, 8);`);
    const migrationDb = { connect: async () => ({ query: db.query.bind(db), release() {} }) };
    assert.equal(await up(migrationDb), true);
    assert.equal(await up(migrationDb), false);
    assert.deepEqual((await db.query('SELECT version FROM app_schema_migrations')).rows, [{ version: VERSION }]);

    const first = await print(ravi, '1250');
    assert.equal(first.version, 1);
    assert.equal(first.created_by, 5);
    assert.equal(first.created_by_name, 'Ravi');
    assert.equal(first.allottee_name, 'MINTU');
    assert.equal(first.file_size, pdf.buffer.length);
    assert.match(first.file_sha256, /^[0-9a-f]{64}$/);
    // A corrected reprint is a new copy, never a replacement.
    const second = await print(admin, 1250, { agreement_type: 'just-agreement' });
    assert.equal(second.version, 2);
    assert.equal((await print(admin, 1251)).version, 1, 'numbering is per shop');
    assert.deepEqual((await listAgreementPrints(ravi, 1250, db)).map(row => [row.version, row.agreement_type, row.created_by_name]),
      [[2, 'just-agreement', 'Kuldeep'], [1, 'with-payment', 'Ravi']]);

    // Another site's sub-admin, another organisation and an unknown shop see nothing.
    await rejects(listAgreementPrints(outsider, 1250, db), 404);
    await rejects(print(outsider, 1250), 404);
    await rejects(listAgreementPrints(foreignAdmin, 1250, db), 404);
    await rejects(print(admin, 999), 404);
    await rejects(print(admin, 'x'), 400);
    // Only a real PDF of a known type is saved; refusals happen before any upload.
    const uploads = stored.length;
    await rejects(print(admin, 1250, { agreement_type: 'draft' }), 400);
    await rejects(print(admin, 1250, {}, { buffer: Buffer.from('<html>') }), 400);
    await rejects(print(admin, 1250, {}, null), 400);
    await rejects(print(admin, 1250, { allottee_name: 'x'.repeat(201) }), 400);
    assert.equal(stored.length, uploads);

    // Two prints at once: the one that loses the number takes the next.
    const racing = async (bytes, shop) => {
      await db.query(`INSERT INTO shop_agreement_prints (organization_id, site_id, plot_id, version, agreement_type, file_key, file_size,
        file_sha256, created_by) VALUES (1, 7, 1250, 3, 'with-payment', 'k', 1, repeat('a', 64), 1)`);
      return store(bytes, shop);
    };
    assert.equal((await print(admin, 1250, {}, pdf, racing)).version, 4);
    // A failed save leaves no orphaned copy in S3.
    const broken = async (bytes, shop) => { await db.exec('ALTER TABLE shop_agreement_prints ADD CONSTRAINT no_more CHECK (version < 5)'); return store(bytes, shop); };
    await assert.rejects(print(admin, 1250, {}, pdf, broken));
    assert.deepEqual(discarded, [`shop_agreements/${stored.length}.pdf`]);

    // Saved copies open by signed link, only through their own shop.
    const sign = async key => 'https://signed/' + key;
    assert.equal(await agreementPrintFileUrl(ravi, 1250, first.id, db, sign), 'https://signed/shop_agreements/1.pdf');
    await rejects(agreementPrintFileUrl(ravi, 1251, first.id, db, sign), 404);
    await rejects(agreementPrintFileUrl(outsider, 1250, first.id, db, sign), 404);
  } finally {
    await db.close();
  }
});
