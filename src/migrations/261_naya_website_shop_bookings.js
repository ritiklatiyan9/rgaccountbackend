import { pathToFileURL } from 'node:url';
import pool from '../config/db.js';

export const VERSION = '261_naya_website_shop_bookings';

export const migrationSql = `
CREATE TABLE public.naya_website_shop_bookings (
  id uuid PRIMARY KEY,
  plot_id integer REFERENCES plots(id) ON DELETE SET NULL,
  site_id integer NOT NULL REFERENCES sites(id),
  shop_no integer NOT NULL CHECK (shop_no BETWEEN 1 AND 219 AND shop_no NOT IN (109, 110, 111)),
  customer_name varchar(120) NOT NULL,
  customer_phone varchar(16) NOT NULL,
  customer_email varchar(254),
  amount integer NOT NULL CHECK (amount > 0),
  currency char(3) NOT NULL CHECK (currency = 'INR'),
  status text NOT NULL CHECK (status IN ('CREATING','CHECKOUT','PENDING','APPROVED','REVIEW_REQUIRED','REFUNDED','CLOSED')),
  razorpay_order_id text UNIQUE,
  razorpay_payment_id text UNIQUE,
  assigned_admin_id integer NOT NULL REFERENCES users(id),
  hold_expires_at timestamptz NOT NULL,
  order_retry_at timestamptz NOT NULL DEFAULT now(),
  next_check_at timestamptz NOT NULL DEFAULT now(),
  paid_at timestamptz,
  refunded_at timestamptz,
  approved_at timestamptz,
  approved_by integer REFERENCES users(id),
  plot_payment_id integer UNIQUE REFERENCES plot_payments(id),
  issue text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'APPROVED' OR (approved_by IS NOT NULL AND approved_at IS NOT NULL AND plot_payment_id IS NOT NULL))
);

CREATE INDEX naya_website_shop_booking_holds_idx ON public.naya_website_shop_bookings (site_id, shop_no, hold_expires_at)
  WHERE status IN ('CREATING','CHECKOUT','PENDING');
CREATE INDEX naya_website_shop_booking_plot_holds_idx ON public.naya_website_shop_bookings (plot_id)
  WHERE status IN ('CREATING','CHECKOUT','PENDING');
CREATE UNIQUE INDEX naya_website_shop_booking_paid_hold_idx ON public.naya_website_shop_bookings (site_id, shop_no)
  WHERE status = 'PENDING';
CREATE INDEX naya_website_shop_booking_review_idx ON public.naya_website_shop_bookings (assigned_admin_id, paid_at DESC)
  WHERE status IN ('PENDING','REVIEW_REQUIRED');
CREATE INDEX naya_website_shop_booking_recovery_idx ON public.naya_website_shop_bookings (next_check_at)
  WHERE status IN ('CHECKOUT','CREATING');

CREATE FUNCTION public.check_naya_website_shop_hold(target_plot integer) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.naya_website_shop_bookings r
    WHERE r.plot_id = target_plot
      AND r.id::text IS DISTINCT FROM current_setting('accounts.naya_shop_booking_id', true)
      AND (r.status = 'PENDING' OR (r.status IN ('CREATING','CHECKOUT') AND r.hold_expires_at > clock_timestamp()))
  ) THEN
    RAISE EXCEPTION 'This shop has an active Naya Baazar website booking. Review it in Plot Payments.'
      USING ERRCODE = '23514', CONSTRAINT = 'naya_website_shop_held';
  END IF;
END $$;

CREATE FUNCTION public.guard_naya_website_shop_plot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.unit_type = 'shop' AND OLD.site_id = 7 THEN
    IF TG_OP = 'DELETE' THEN
      PERFORM public.check_naya_website_shop_hold(OLD.id);
      RETURN OLD;
    END IF;
    IF (NEW.status, NEW.buyer_name, NEW.buyer_member_id, NEW.site_id, NEW.unit_type, NEW.plot_no, NEW.plot_tag,
        NEW.approval_status, NEW.booking_cancelled_at)
         IS DISTINCT FROM (OLD.status, OLD.buyer_name, OLD.buyer_member_id, OLD.site_id, OLD.unit_type, OLD.plot_no, OLD.plot_tag,
        OLD.approval_status, OLD.booking_cancelled_at) THEN
      PERFORM public.check_naya_website_shop_hold(OLD.id);
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER zz_naya_website_shop_plot_guard BEFORE UPDATE OR DELETE ON plots
  FOR EACH ROW EXECUTE FUNCTION public.guard_naya_website_shop_plot();

CREATE FUNCTION public.guard_naya_website_shop_booking() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.site_id = 7 AND NEW.plot_id IS NOT NULL AND upper(coalesce(NEW.status, '')) NOT LIKE 'CANCEL%' THEN
    IF TG_OP = 'UPDATE' THEN
      IF NEW.plot_id IS NOT DISTINCT FROM OLD.plot_id AND NEW.status IS NOT DISTINCT FROM OLD.status THEN
        RETURN NEW;
      END IF;
    END IF;
    PERFORM 1 FROM plots WHERE id = NEW.plot_id AND site_id = 7 AND unit_type = 'shop' FOR UPDATE;
    IF FOUND THEN PERFORM public.check_naya_website_shop_hold(NEW.plot_id); END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER naya_website_shop_booking_guard BEFORE INSERT OR UPDATE OF plot_id, site_id, status ON bookings
  FOR EACH ROW EXECUTE FUNCTION public.guard_naya_website_shop_booking();

CREATE FUNCTION public.guard_naya_website_shop_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.plot_id, NEW.site_id, NEW.amount, NEW.payment_type, NEW.bank_details, NEW.date, NEW.status)
      IS NOT DISTINCT FROM (OLD.plot_id, OLD.site_id, OLD.amount, OLD.payment_type, OLD.bank_details, OLD.date, OLD.status)
    THEN RETURN NEW; END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM public.naya_website_shop_bookings WHERE plot_payment_id = OLD.id) THEN
    RAISE EXCEPTION 'This receipt records a captured Razorpay payment. Post any adjustment through the refund or reconciliation workflow.'
      USING ERRCODE = '23514', CONSTRAINT = 'naya_website_shop_receipt_protected';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER naya_website_shop_receipt_guard BEFORE UPDATE OR DELETE ON plot_payments
  FOR EACH ROW EXECUTE FUNCTION public.guard_naya_website_shop_receipt();
`;

export async function up(database = pool) {
  const client = await database.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [VERSION]);
    const existing = await client.query('SELECT 1 FROM app_schema_migrations WHERE version = $1', [VERSION]);
    if (!existing.rows.length) {
      await client.query(migrationSql);
      await client.query('INSERT INTO app_schema_migrations(version) VALUES ($1)', [VERSION]);
    }
    await client.query('COMMIT');
    return !existing.rows.length;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  up().then(applied => console.log(applied ? 'Naya Baazar shop booking schema applied' : 'Naya Baazar shop booking schema is current'))
    .catch(error => { console.error(error.message); process.exitCode = 1; })
    .finally(() => pool.end());
}
