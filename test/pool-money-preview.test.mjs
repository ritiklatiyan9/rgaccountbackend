import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { IncomingMessage, ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';
import { createPoolMoneyPreviewApp, isPoolPreviewOrigin, poolPreviewPort } from '../scripts/pool-money-preview.mjs';
import { createMemberKycRouter } from '../src/routes/memberKyc.routes.js';
import pool from '../src/config/db.js';
import { cacheSet, clearCacheByPrefixes } from '../src/config/cache.js';

function request(app, { method = 'GET', path = '/health', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const socket = new PassThrough();
    const req = new IncomingMessage(socket);
    req.method = method; req.url = path; req.httpVersion = '1.1';
    req.httpVersionMajor = 1; req.httpVersionMinor = 1; req.complete = true;
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    req.headers = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
    if (payload) Object.assign(req.headers, { 'content-type': 'application/json', 'content-length': String(payload.length) });
    const res = new ServerResponse(req), chunks = [];
    const timer = setTimeout(() => { socket.destroy(); reject(new Error(`Timed out: ${method} ${path}`)); }, 3000);
    socket.on('data', chunk => chunks.push(chunk)); socket.on('error', reject);
    res.assignSocket(socket); res.on('error', reject);
    res.on('finish', () => {
      clearTimeout(timer);
      const raw = Buffer.concat(chunks).toString();
      let text = raw.slice(raw.indexOf('\r\n\r\n') + 4);
      if (res.getHeader('transfer-encoding') === 'chunked' || /^HTTP\/1\.1[^\r]+\r\n[\s\S]*?transfer-encoding: chunked/i.test(raw)) {
        let remaining = text; text = '';
        while (remaining.length) {
          const end = remaining.indexOf('\r\n');
          const size = Number.parseInt(remaining.slice(0, end), 16);
          if (!size) break;
          text += remaining.slice(end + 2, end + 2 + size);
          remaining = remaining.slice(end + 2 + size + 2);
        }
      }
      resolve({ status: res.statusCode, headers: res.getHeaders(), body: text ? JSON.parse(text) : null });
      socket.destroy();
    });
    app.handle(req, res); if (payload) req.push(payload); req.push(null);
  });
}

test('agreement defaults use the selected site, merge partial edits, and restore inherited fields', async t => {
  t.mock.method(console, 'error', () => {});
  let overrides = {};
  const database = { async query(sql, args) {
    if (sql.includes('FROM sites s')) {
      assert.match(sql, /s\.organization_id = \$2/);
      assert.match(sql, /user_sites WHERE site_id = s\.id AND user_id = \$4/);
      assert.equal(args[1], 3);
      return { rows: args[0] === 7 ? [{ id: 7, profile: { approval_number: 'P1' }, has_letterhead: true }] : [] };
    }
    assert.equal(args[0], 7);
    if (sql.includes('FROM project_settings')) return { rows: [{ company_legal_name: 'Example Ltd', document_config: { signatory_name: 'Dev' } }] };
    assert.equal(args[1], 'shop_agreement_defaults');
    if (sql.includes('INSERT INTO application_settings')) {
      assert.equal(args[3], 15);
      assert.match(sql, /setting_value \|\| \$3::jsonb/);
      overrides = Object.fromEntries(Object.entries({ ...overrides, ...JSON.parse(args[2]) }).filter(([, v]) => v != null));
    }
    return { rows: [{ setting_value: overrides }] };
  } };
  const app = createPoolMoneyPreviewApp({
    database, poolMoneyRouter: express.Router(), audit: (_req, _res, next) => next(),
    authenticate(req, res, next) {
      const role = req.header('role');
      if (!role) return res.status(401).json({ message: 'Authentication required.' });
      req.user = { id: 15, organization_id: 3, role, permissionsByModule: new Map([['plot_payments', { can_read: true }]]) };
      next();
    },
  });
  const path = '/plots/agreement-settings?site_id=7';
  const send = (method, role, fields, url = path) => request(app, { method, path: url, headers: { role }, body: fields && { fields } });
  assert.equal((await request(app, { path })).status, 401);
  assert.equal((await send('GET', 'admin', undefined, '/plots/agreement-settings?site_id=8')).status, 404);
  assert.equal((await send('GET', 'admin', undefined, '/plots/agreement-settings')).status, 400);
  assert.equal((await send('PUT', 'sub_admin', { company_cin: 'C1' })).status, 403);
  assert.equal((await send('PUT', 'admin', { applicant_name: 'wrong scope' })).status, 400);
  assert.equal((await send('PUT', 'admin', { deed_date: '2026-02-31' })).status, 400);
  assert.equal((await send('PUT', 'admin', { approval_area_sqm: '0' })).status, 400);
  const first = await send('GET', 'sub_admin');
  assert.equal(first.body.site_id, 7);
  assert.equal(first.headers['cache-control'], 'no-store');
  assert.deepEqual(first.body.fields, { company_legal_name: 'Example Ltd', signatory_name: 'Dev', approval_number: 'P1' });
  await send('PUT', 'admin', { company_legal_name: 'New Ltd', architect: 'Asha' });
  const changed = await send('PUT', 'admin', { company_legal_name: '', deed_date: '2026-11-20' });
  assert.equal(changed.body.fields.company_legal_name, 'Example Ltd');
  assert.equal(changed.body.fields.architect, 'Asha');
  assert.deepEqual((await send('GET', 'admin')).body, changed.body);
});

test('preview isolates routes, rejects foreign origins and requires session proof before module access', async t => {
  t.mock.method(console, 'error', () => {});
  let moduleReads = 0, dbReads = 0;
  const router = express.Router();
  router.get('/pool-money', (_req, res) => { moduleReads++; res.json({ rows: [] }); });
  const app = createPoolMoneyPreviewApp({
    authenticate: (req, res, next) => {
      if (req.header('Authorization') !== 'Bearer verified') return res.status(401).json({ message: 'Authentication required' });
      req.user = req.header('X-Read-Only') ? {
        id: 2, organization_id: 1, role: 'sub_admin', permissionsByModule: new Map([['plot_payments', { can_read: true }]]),
      } : { id: 1, organization_id: 1, role: 'admin' };
      next();
    },
    poolMoneyRouter: router,
    memberKycRouter: createMemberKycRouter({ authenticate: (_req, _res, next) => next() }),
    database: { query: async sql => { assert.match(sql, /^SELECT/); dbReads++; return { rows: [] }; } },
    audit: (_req, _res, next) => next(),
  });
  assert.equal((await request(app)).body.service, 'pool-money-preview');
  for (const path of ['/plots/pool-money', '/sites', '/sites/7', '/plots/42/installments?view=agreement',
    '/plots/42/installment-payments?view=agreement', '/plots/payments/list?plot_id=42&view=agreement', '/plots/payments/list?plot_id=42']) {
    assert.equal((await request(app, { path })).status, 401);
  }
  const deletePayment = { path: '/plots/payments/42', method: 'DELETE' };
  assert.equal((await request(app, deletePayment)).status, 401);
  assert.equal((await request(app, { ...deletePayment, headers: { Authorization: 'Bearer verified', 'X-Read-Only': '1' } })).status, 403);
  assert.equal(moduleReads, 0); assert.equal(dbReads, 0);
  assert.equal((await request(app, { path: '/wallet' })).status, 404);
  assert.equal((await request(app, { path: '/plots/payments', method: 'POST', body: {} })).status, 404);
  assert.equal((await request(app, { headers: { Origin: 'https://foreign.example' } })).status, 403);
  const response = await request(app, { path: '/plots/pool-money', headers: { Authorization: 'Bearer verified' } });
  assert.equal(response.status, 200); assert.equal(moduleReads, 1); assert.equal(response.headers['cache-control'], 'no-store');
  const startKyc = { method: 'POST', path: '/member-kyc/cases', body: { require_new_member: true } };
  assert.equal((await request(app, startKyc)).status, 401);
  const invalidKyc = await request(app, { ...startKyc, headers: { Authorization: 'Bearer verified' } });
  assert.equal(invalidKyc.status, 400);
  assert.equal(invalidKyc.headers['cache-control'], 'no-store');
});

test('transfer studio route checks session and plot-payments read access before listing a project', async t => {
  t.mock.method(console, 'error', () => {});
  const shop = { id: 5, plot_no: 'A-16', status: 'RESALE', transfer_id: null };
  const calls = [];
  const app = createPoolMoneyPreviewApp({
    authenticate(req, res, next) {
      const caller = req.header('Authorization');
      if (!caller) return res.status(401).json({ message: 'Authentication required' });
      req.user = { id: 15, organization_id: 3, role: 'sub_admin', permissionsByModule: new Map([
        ['plot_payments', { can_read: caller === 'Bearer reader' }],
      ]) };
      next();
    },
    database: { async query(_sql, args) { calls.push(args); return { rows: [shop] }; } },
    poolMoneyRouter: express.Router(),
    audit: (_req, _res, next) => next(),
  });
  const path = '/plots/sale-transfers?site_id=7';
  assert.equal((await request(app, { path })).status, 401);
  assert.equal((await request(app, { path, headers: { Authorization: 'Bearer no-access' } })).status, 403);
  assert.equal((await request(app, { path: '/plots/sale-transfers', headers: { Authorization: 'Bearer reader' } })).status, 400);
  assert.deepEqual(calls, []);
  const response = await request(app, { path, headers: { Authorization: 'Bearer reader' } });
  assert.equal(response.status, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.deepEqual(response.body, { shops: [shop] });
  assert.deepEqual(calls, [[7, 3, false, 15]]);
});

test('profile save and property mutations retain org checks and reject unrelated changes', async () => {
  const calls = [];
  let actor = { id: 1, organization_id: 1, role: 'admin' };
  const router = express.Router();
  const app = createPoolMoneyPreviewApp({
    authenticate: (req, _res, next) => { req.user = actor; next(); }, poolMoneyRouter: router,
    database: { query: async (sql, args) => {
      assert.match(sql, /organization_id/);
      if (Number(args[0]) === 99) return { rows: [] };
      return { rows: [{ id: 7, site_id: 7, organization_id: 1, unit_type: 'shop', project_profile: { inventory_type: 'shops' } }] };
    } },
    saveProjectProfile: (req, res) => { calls.push(['profile', req.body]); res.json({ site: req.previewSite }); },
    createShop: (req, res) => { calls.push(['create', req.body]); res.status(201).json({ plot: { id: 1 } }); },
    updateShop: (req, res) => { calls.push(['update', req.body]); res.json({ plot: { id: 1 } }); },
    audit: (_req, _res, next) => next(),
  });
  assert.equal((await request(app, { path: '/sites/99' })).status, 404);
  assert.equal((await request(app, { path: '/sites/7x' })).status, 400);
  assert.equal((await request(app, { method: 'PUT', path: '/sites/7', body: { project_profile: {}, name: 'Different name' } })).status, 400);
  assert.equal((await request(app, { method: 'PUT', path: '/sites/7', body: { project_profile: { inventory_type: 'shops' } } })).status, 200);
  assert.equal((await request(app, { method: 'POST', path: '/plots', body: { site_id: 7, unit_type: 'plot' } })).status, 201);
  assert.equal((await request(app, { method: 'POST', path: '/plots', body: { site_id: 99, unit_type: 'shop' } })).status, 404);
  assert.equal((await request(app, { method: 'POST', path: '/plots', body: { site_id: 7, unit_type: 'shop' } })).status, 201);
  assert.equal((await request(app, { method: 'PUT', path: '/plots/1', body: { sale_price: 2500000 } })).status, 200);
  assert.equal((await request(app, { method: 'PUT', path: '/plots/1', body: { site_id: 8 } })).status, 400);
  actor = { ...actor, role: 'sub_admin' };
  assert.equal((await request(app, { method: 'PUT', path: '/sites/7', body: { project_profile: {} } })).status, 403);
  assert.deepEqual(calls.map(([action]) => action), ['profile', 'create', 'create', 'update']);
});

test('preview listening ports and browser origins are constrained', () => {
  assert.equal(poolPreviewPort('8009'), 8009);
  for (const port of [0, 65536, '8009oops', NaN]) assert.throws(() => poolPreviewPort(port));
  for (const origin of [undefined, 'http://localhost:5173', 'http://127.0.0.1:5173']) assert.equal(isPoolPreviewOrigin(origin), true);
  for (const origin of ['http://localhost:5174', 'https://example.com', 'http://127.0.0.1:5173.evil.example']) assert.equal(isPoolPreviewOrigin(origin), false);
});

test('booking preview retains session authentication for member links and exposes only plot GraphQL fields', async () => {
  const router = express.Router(), members = express.Router();
  members.get('/plot-options', (_req, res) => res.json({ plots: [] }));
  const app = createPoolMoneyPreviewApp({
    authenticate: (req, res, next) => {
      if (req.header('Authorization') !== 'Bearer verified') return res.status(401).json({ message: 'Authentication required' });
      req.user = { id: 1, organization_id: 1, role: 'admin' }; next();
    },
    poolMoneyRouter: router, memberRouter: members, plotGraphql: true,
    database: { query: async () => { throw new Error('This schema check must not query live records'); } },
    audit: (_req, _res, next) => next(),
  });
  assert.equal((await request(app, { path: '/members/plot-options' })).status, 401);
  assert.equal((await request(app, { path: '/graphql', method: 'POST', body: { query: '{ __typename }' } })).status, 401);
  const headers = { Authorization: 'Bearer verified' };
  assert.equal((await request(app, { path: '/members/plot-options', headers })).status, 200);
  const response = await request(app, { path: '/graphql', method: 'POST', headers, body: { query: '{ __schema { queryType { fields { name } } mutationType { fields { name } } } }' } });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.data.__schema.queryType.fields.map(field => field.name).sort(), ['plotPageData', 'plotPaymentDetail']);
  assert.deepEqual(response.body.data.__schema.mutationType.fields.map(field => field.name), ['invalidatePlotCache']);
  assert.equal((await request(app)).body.plot_co_applicants, true);
});

test('the preview rereads plot status after an approval in another process', async t => {
  const key = 'plots:pageData:7:creator:all';
  let approvalStatus = 'pending';
  t.mock.method(pool, 'query', async sql => ({ rows: sql.includes('ORDER BY p.plot_no ASC')
    ? [{ id: 1091, approval_status: approvalStatus }] : [] }));
  t.after(() => clearCacheByPrefixes([key]));
  await cacheSet(key, { plots: [{ id: 1091, approval_status: 'pending' }] }, 60);
  const app = createPoolMoneyPreviewApp({
    authenticate: (req, _res, next) => { req.user = { id: 1, organization_id: 1, role: 'admin' }; next(); },
    poolMoneyRouter: express.Router(), plotGraphql: true, audit: (_req, _res, next) => next(),
  });
  const read = async () => {
    const result = await request(app, { path: '/graphql', method: 'POST', body: {
      query: '{ plotPageData(siteId: "7") { plots { id approval_status } } }',
    } });
    assert.equal(result.status, 200);
    assert.equal(result.body.errors, undefined);
    return result.body.data.plotPageData.plots[0];
  };
  assert.deepEqual(await read(), { id: '1091', approval_status: 'pending' });
  approvalStatus = 'approved';
  assert.deepEqual(await read(), { id: '1091', approval_status: 'approved' });
});

test('optional NOC preview exposes only the five guarded certificate routes', async () => {
  const calls=[];
  const handler=name=>(req,res)=>{calls.push(name);res.json({route:name,id:req.params.id});};
  const options={
    authenticate:(req,res,next)=>{
      if(req.header('Authorization')!=='Bearer verified')return res.status(401).json({message:'Authentication required'});
      req.user={id:1,organization_id:1,role:'admin'};next();
    },
    poolMoneyRouter:express.Router(),registryNoc:true,
    nocHandlers:Object.fromEntries(['getRegistryNoc','saveRegistryNoc','approveRegistryNoc','getPlotNocRegistry','createPlotNocRegistry'].map(name=>[name,handler(name)])),
    audit:(_req,_res,next)=>next(),
  };
  const app=createPoolMoneyPreviewApp(options);
  const paths=[['GET','/registries/1/noc'],['PUT','/registries/1/noc'],['PUT','/registries/1/noc/approve'],['GET','/plots/1/registry-noc'],['POST','/plots/1/noc-workspace']];
  for(const [method,path] of paths)assert.equal((await request(app,{method,path})).status,401);
  assert.deepEqual(calls,[]);
  for(const [method,path] of paths)assert.equal((await request(app,{method,path,headers:{Authorization:'Bearer verified'},...(method==='GET'?{}:{body:{}})})).status,200);
  assert.equal(calls.length,5);
  for(const [method,path] of [['GET','/registries'],['GET','/registries/1'],['POST','/registries'],['PUT','/registries/1'],['DELETE','/registries/1']])assert.equal((await request(app,{method,path,headers:{Authorization:'Bearer verified'}})).status,404);
  const disabled=createPoolMoneyPreviewApp({...options,registryNoc:false});
  assert.equal((await request(disabled,{path:'/registries/1/noc'})).status,404);
});
