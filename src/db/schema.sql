CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT UNIQUE NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'customer' CHECK (role IN ('customer','owner','admin')),
  business_name TEXT NOT NULL DEFAULT '',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cities (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  state TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE (name, state)
);

CREATE TABLE IF NOT EXISTS turfs (
  id SERIAL PRIMARY KEY,
  owner_id INT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  city TEXT NOT NULL,
  state TEXT NOT NULL,
  area TEXT NOT NULL DEFAULT '',
  pincode TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL,
  lat DOUBLE PRECISION,
  lng DOUBLE PRECISION,
  sports TEXT[] NOT NULL,
  amenities TEXT[] NOT NULL DEFAULT '{}',
  images TEXT[] NOT NULL DEFAULT '{}',
  price_per_hour INT NOT NULL CHECK (price_per_hour > 0),
  open_hour INT NOT NULL DEFAULT 6 CHECK (open_hour BETWEEN 0 AND 23),
  close_hour INT NOT NULL DEFAULT 23 CHECK (close_hour BETWEEN 1 AND 24),
  indoor BOOLEAN NOT NULL DEFAULT FALSE,
  dimensions TEXT NOT NULL DEFAULT '',
  flooring TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  requires_approval BOOLEAN NOT NULL DEFAULT FALSE,
  featured BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  reject_reason TEXT NOT NULL DEFAULT '',
  rating NUMERIC(2,1) NOT NULL DEFAULT 0,
  review_count INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (close_hour > open_hour)
);
CREATE INDEX IF NOT EXISTS idx_turfs_city ON turfs(city);
CREATE INDEX IF NOT EXISTS idx_turfs_status ON turfs(status);
CREATE INDEX IF NOT EXISTS idx_turfs_owner ON turfs(owner_id);

CREATE TABLE IF NOT EXISTS bookings (
  id SERIAL PRIMARY KEY,
  code TEXT UNIQUE NOT NULL,
  turf_id INT NOT NULL REFERENCES turfs(id),
  user_id INT NOT NULL REFERENCES users(id),
  sport TEXT NOT NULL,
  day DATE NOT NULL,
  start_hour INT NOT NULL,
  end_hour INT NOT NULL,
  subtotal INT NOT NULL,
  platform_fee INT NOT NULL,
  commission INT NOT NULL,
  amount INT NOT NULL,
  payment_method TEXT NOT NULL,
  payment_status TEXT NOT NULL CHECK (payment_status IN ('paid','pay_at_turf','refunded')),
  status TEXT NOT NULL CHECK (status IN ('pending','confirmed','rejected','cancelled')),
  refund INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_bookings_user ON bookings(user_id);
CREATE INDEX IF NOT EXISTS idx_bookings_turf_day ON bookings(turf_id, day);

-- One row per booked hour. The primary key makes double-booking impossible,
-- even when two users book at the same instant.
CREATE TABLE IF NOT EXISTS booking_slots (
  turf_id INT NOT NULL REFERENCES turfs(id),
  day DATE NOT NULL,
  hour INT NOT NULL,
  booking_id INT NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  PRIMARY KEY (turf_id, day, hour)
);

CREATE TABLE IF NOT EXISTS blocked_slots (
  turf_id INT NOT NULL REFERENCES turfs(id) ON DELETE CASCADE,
  day DATE NOT NULL,
  hour INT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (turf_id, day, hour)
);

CREATE TABLE IF NOT EXISTS slot_holds (
  turf_id INT NOT NULL REFERENCES turfs(id) ON DELETE CASCADE,
  day DATE NOT NULL,
  hour INT NOT NULL,
  user_id INT NOT NULL REFERENCES users(id),
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (turf_id, day, hour)
);

CREATE TABLE IF NOT EXISTS reviews (
  id SERIAL PRIMARY KEY,
  turf_id INT NOT NULL REFERENCES turfs(id) ON DELETE CASCADE,
  user_id INT NOT NULL REFERENCES users(id),
  rating INT NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (turf_id, user_id)
);

CREATE TABLE IF NOT EXISTS complaints (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id),
  booking_id INT REFERENCES bookings(id),
  subject TEXT NOT NULL,
  message TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  admin_note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT INTO settings(key, value) VALUES ('commission_percent','10'), ('platform_fee_percent','3')
ON CONFLICT (key) DO NOTHING;

-- ===== Security + Razorpay payments (idempotent migrations) =====
ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INT NOT NULL DEFAULT 0;


ALTER TABLE bookings ADD COLUMN IF NOT EXISTS razorpay_order_id TEXT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS razorpay_payment_id TEXT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS razorpay_refund_id TEXT;
-- none | pending (to send) | initiated (sent to Razorpay) | processed | failed (admin can retry)
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS refund_status TEXT NOT NULL DEFAULT 'none';
CREATE UNIQUE INDEX IF NOT EXISTS uq_bookings_rzp_payment ON bookings(razorpay_payment_id) WHERE razorpay_payment_id IS NOT NULL;

-- One row per Razorpay order. The booking is created ONLY after the payment is verified server-side.
CREATE TABLE IF NOT EXISTS payment_orders (
  id SERIAL PRIMARY KEY,
  razorpay_order_id TEXT UNIQUE NOT NULL,
  user_id INT NOT NULL REFERENCES users(id),
  turf_id INT NOT NULL REFERENCES turfs(id),
  sport TEXT NOT NULL,
  day DATE NOT NULL,
  hours INT[] NOT NULL,
  subtotal INT NOT NULL,
  platform_fee INT NOT NULL,
  commission INT NOT NULL,
  amount INT NOT NULL,
  status TEXT NOT NULL DEFAULT 'created' CHECK (status IN ('created','paid','failed')),
  razorpay_payment_id TEXT,
  booking_id INT REFERENCES bookings(id),
  refund_id TEXT,
  note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_payment_orders_user ON payment_orders(user_id);

-- ===== Google login, owner approval, sessions, images, audit =====
ALTER TABLE users ALTER COLUMN phone DROP NOT NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS google_sub TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS picture TEXT NOT NULL DEFAULT '';
-- owners must be approved by an admin before they can use the app. Existing owners stay approved.
ALTER TABLE users ADD COLUMN IF NOT EXISTS owner_status TEXT NOT NULL DEFAULT 'approved';
ALTER TABLE users ADD COLUMN IF NOT EXISTS owner_reject_reason TEXT NOT NULL DEFAULT '';
DO $$ BEGIN
  ALTER TABLE users ADD CONSTRAINT users_owner_status_chk CHECK (owner_status IN ('pending','approved','rejected'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS uq_users_google_sub ON users(google_sub) WHERE google_sub IS NOT NULL;
DO $$ BEGIN
  CREATE UNIQUE INDEX IF NOT EXISTS uq_users_email ON users(lower(email)) WHERE email <> '';
EXCEPTION WHEN unique_violation THEN RAISE NOTICE 'duplicate emails exist; uq_users_email not created'; END $$;
DROP TABLE IF EXISTS otps;

-- Rotating refresh tokens (access tokens are short-lived). Re-use of an old refresh token revokes the whole login.
CREATE TABLE IF NOT EXISTS sessions (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  family TEXT NOT NULL,
  token_hash TEXT UNIQUE NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  rotated_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

-- Turf photos live in the database so they survive redeploys on hosts with ephemeral disks.
CREATE TABLE IF NOT EXISTS images (
  id TEXT PRIMARY KEY,
  uploader_id INT NOT NULL REFERENCES users(id),
  mime TEXT NOT NULL,
  size INT NOT NULL,
  data BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_images_uploader ON images(uploader_id);

CREATE TABLE IF NOT EXISTS audit_log (
  id SERIAL PRIMARY KEY,
  actor_id INT REFERENCES users(id),
  action TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  meta JSONB NOT NULL DEFAULT '{}',
  ip TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ===== Push notifications + account deletion =====
CREATE TABLE IF NOT EXISTS device_tokens (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token TEXT UNIQUE NOT NULL,
  platform TEXT NOT NULL DEFAULT 'android',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_device_tokens_user ON device_tokens(user_id);
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS reminded_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

-- ===== Razorpay Route (owner payouts), reviews v2 =====
-- Bank details are sent to Razorpay and NOT stored here. We keep only the linked-account id, status and masked values.
CREATE TABLE IF NOT EXISTS owner_payouts (
  owner_id INT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  legal_name TEXT NOT NULL,
  business_type TEXT NOT NULL,
  rzp_account_id TEXT,
  rzp_stakeholder_id TEXT,
  rzp_product_id TEXT,
  status TEXT NOT NULL DEFAULT 'created',   -- created | under_review | needs_clarification | activated | suspended | rejected
  status_detail TEXT NOT NULL DEFAULT '',
  bank_last4 TEXT NOT NULL DEFAULT '',
  ifsc TEXT NOT NULL DEFAULT '',
  beneficiary TEXT NOT NULL DEFAULT '',
  pan_last4 TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Online payment is offered only for turfs whose owner can receive payouts (or that the platform owns).
ALTER TABLE turfs ADD COLUMN IF NOT EXISTS online_payments BOOLEAN NOT NULL DEFAULT false;
UPDATE turfs SET online_payments = true WHERE owner_id IN (SELECT id FROM users WHERE role='admin');
UPDATE turfs t SET online_payments = true FROM owner_payouts p WHERE p.owner_id = t.owner_id AND p.status = 'activated';

ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS route_account TEXT;
ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS owner_share INT NOT NULL DEFAULT 0;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS owner_share INT NOT NULL DEFAULT 0;      -- subtotal - commission
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS route_account TEXT;                         -- set when the owner's share was split at payment time
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS route_reversed INT;                         -- rupees already pulled back from the owner on refund
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS commission_settled BOOLEAN NOT NULL DEFAULT false; -- pay-at-turf commission collected from the owner
UPDATE bookings SET owner_share = subtotal - commission WHERE owner_share = 0 AND subtotal > 0;

ALTER TABLE reviews ADD COLUMN IF NOT EXISTS owner_reply TEXT NOT NULL DEFAULT '';
ALTER TABLE reviews ADD COLUMN IF NOT EXISTS replied_at TIMESTAMPTZ;
ALTER TABLE reviews ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
