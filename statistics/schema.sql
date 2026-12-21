CREATE TABLE IF NOT EXISTS visitors (
  day TEXT NOT NULL,
  visitor TEXT NOT NULL,
  dfu INTEGER NOT NULL,
  PRIMARY KEY (day, visitor)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS devices (
  device TEXT PRIMARY KEY,
  profile TEXT NOT NULL DEFAULT 'unknown',
  version INTEGER,
  upgraded_day TEXT
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS by_upgrade ON devices(upgraded_day);
CREATE TABLE IF NOT EXISTS transfers (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  attempts INTEGER NOT NULL,
  successes INTEGER NOT NULL
);
INSERT OR IGNORE INTO transfers VALUES (1, 0, 0);
