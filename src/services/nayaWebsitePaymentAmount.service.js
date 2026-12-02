import pool from '../config/db.js';
import applicationSettings from '../models/ApplicationSetting.model.js';

export const NAYA_SITE_ID = 7;
export const NAYA_SITE_NAME = 'Naya Baazar Unn Commercial';
const KEY = 'naya_website_payment_amount_paise';
const DEFAULT_AMOUNT = 10_000_000;
const MIN_AMOUNT = 100;
// Booking amounts are stored as a PostgreSQL integer in paise.
const MAX_AMOUNT = 2_147_483_647;
const settingsError = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });

export function isWebsitePaymentAmount(amount) {
  return Number.isInteger(amount) && amount >= MIN_AMOUNT && amount <= MAX_AMOUNT;
}

export async function getNayaWebsitePaymentAmount(db = pool) {
  return applicationSettings.getJson(NAYA_SITE_ID, KEY, DEFAULT_AMOUNT, db);
}

async function authorize(actor, db) {
  if (actor?.role !== 'super_admin') {
    throw settingsError(403, 'WEBSITE_PAYMENT_ACCESS_DENIED', 'Only a Super Admin can manage the website payment amount.');
  }
  const { rows } = await db.query('SELECT id FROM sites WHERE id = $1 AND name = $2 AND organization_id = $3',
    [NAYA_SITE_ID, NAYA_SITE_NAME, actor.organization_id]);
  if (!rows.length) throw settingsError(404, 'WEBSITE_PAYMENT_SITE_NOT_FOUND', 'Naya Baazar Unn Commercial is unavailable to this account.');
}

function settings(amountPaise) {
  return {
    siteId: NAYA_SITE_ID, siteName: NAYA_SITE_NAME, currency: 'INR',
    amountPaise, minimumAmountPaise: MIN_AMOUNT, maximumAmountPaise: MAX_AMOUNT,
  };
}

export async function readNayaWebsitePaymentSettings(actor, db = pool) {
  await authorize(actor, db);
  return settings(await getNayaWebsitePaymentAmount(db));
}

export async function saveNayaWebsitePaymentSettings(actor, amountPaise, db = pool) {
  await authorize(actor, db);
  if (!isWebsitePaymentAmount(amountPaise)) {
    throw settingsError(400, 'WEBSITE_PAYMENT_AMOUNT_INVALID', 'Enter an amount between ₹1 and ₹2,14,74,836.47.');
  }
  return settings(await applicationSettings.setJson(NAYA_SITE_ID, KEY, amountPaise, actor.id, db));
}
