-- Accounts. A person is identified by Google's subject ID; the email is kept only so that
-- special status can be granted by address.
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  google_sub TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL,
  tier TEXT NOT NULL DEFAULT 'free' CHECK (tier IN ('free', 'special', 'paid')),
  created_at INTEGER NOT NULL
);
CREATE INDEX users_email ON users (email);

-- Addresses that get special status, whether or not they have signed in yet.
CREATE TABLE grants (
  email TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);

-- Only a hash of each session token is stored, so a copy of this table cannot be used to sign in.
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  csrf TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions (user_id);

-- One row per Claude call. Quotas are counts of these rows and budgets are sums of cost_micro,
-- so a single INSERT ... SELECT can check every limit and reserve the cost atomically.
-- cost_micro holds the most the call could cost until it finishes, then what it did cost.
CREATE TABLE calls (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  pool TEXT NOT NULL CHECK (pool IN ('special', 'paid')),
  day TEXT NOT NULL,
  month TEXT NOT NULL,
  cost_micro INTEGER NOT NULL CHECK (cost_micro >= 0),
  state TEXT NOT NULL CHECK (state IN ('reserved', 'done', 'failed')),
  created_at INTEGER NOT NULL
);
CREATE INDEX calls_user_day ON calls (user_id, day);
CREATE INDEX calls_user_month ON calls (user_id, month);
CREATE INDEX calls_pool_month ON calls (pool, month);

-- Fixed-window request counters for rate limits. The key is an account ID or a hashed IP address.
CREATE TABLE rate (
  key TEXT NOT NULL,
  window INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (key, window)
);

-- Budget warnings already sent, so each level is sent once a month.
CREATE TABLE notices (
  pool TEXT NOT NULL,
  month TEXT NOT NULL,
  level INTEGER NOT NULL,
  PRIMARY KEY (pool, month, level)
);

-- Switches the owner can flip without a deploy.
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT INTO settings (key, value) VALUES ('claude', 'on');
