import { addBookingMonths, validPlanDate } from './pendingPlotPayments.service.js';

export const UNN_NOVEMBER_BOOKING_DATE = '2026-11-22';
export const UNN_SHOP_SITE_ID = 7;
export const UNN_NOVEMBER_DUE_DATES = [UNN_NOVEMBER_BOOKING_DATE, '2027-03-07', '2027-07-07', '2027-11-07'];
export const UNN_SHOP_GRACE_DAYS = 15;

const calendarDate = value => value instanceof Date
  ? [value.getFullYear(), value.getMonth() + 1, value.getDate()].map(part => String(part).padStart(2, '0')).join('-')
  : String(value || '').slice(0, 10);

export const isUnnNovemberBooking = plot => Number(plot.site_id) === UNN_SHOP_SITE_ID
  && plot.unit_type === 'shop' && calendarDate(plot.booking_date) === UNN_NOVEMBER_BOOKING_DATE
  && String(plot.plot_tag || '').trim().toUpperCase() !== 'OLD' && !plot.booking_cancelled_at;

export const unnNovemberBookingSql = alias => `(${alias}.site_id=${UNN_SHOP_SITE_ID}
  AND to_jsonb(${alias})->>'unit_type'='shop'
  AND to_jsonb(${alias})->>'booking_date'='${UNN_NOVEMBER_BOOKING_DATE}'
  AND UPPER(TRIM(COALESCE(to_jsonb(${alias})->>'plot_tag',''))) <> 'OLD'
  AND to_jsonb(${alias})->>'booking_cancelled_at' IS NULL)`;

export function unnShopInstallmentDeadlines(dueDate) {
  const date = calendarDate(dueDate);
  if (!validPlanDate(date)) return null;
  const day = Date.parse(date);
  const graceEnds = new Date(day + UNN_SHOP_GRACE_DAYS * 86_400_000).toISOString().slice(0, 10);
  return {
    graceEnds,
    penaltyStarts: new Date(Date.parse(graceEnds) + 86_400_000).toISOString().slice(0, 10),
    cancellationEligible: addBookingMonths(graceEnds, 1),
  };
}
