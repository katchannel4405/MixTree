-- MixTree のデータベース（Cloudflare D1）
-- D1 の「コンソール」にこの内容をすべて貼り付けて実行する。何度実行しても大丈夫。

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  color TEXT,
  x TEXT DEFAULT '',
  photo TEXT DEFAULT '',
  created_at INTEGER,
  admin INTEGER DEFAULT 0,
  banned_at INTEGER,
  banned_by TEXT,
  notify INTEGER DEFAULT 1,
  followers_public INTEGER DEFAULT 1
);

CREATE TABLE IF NOT EXISTS songs (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  artist TEXT DEFAULT '',
  bpm TEXT DEFAULT '',
  bpm_by TEXT,
  bpm_at INTEGER,
  created_by TEXT,
  created_at INTEGER,
  itunes_id INTEGER,
  deezer_id INTEGER,
  artwork TEXT DEFAULT '',
  trans_out INTEGER DEFAULT 0,
  deleted INTEGER DEFAULT 0,
  updated_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS songs_itunes ON songs(itunes_id) WHERE itunes_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS songs_deezer ON songs(deezer_id) WHERE deezer_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS songs_updated ON songs(updated_at);
CREATE INDEX IF NOT EXISTS songs_created_by ON songs(created_by);
CREATE INDEX IF NOT EXISTS songs_bpm_by ON songs(bpm_by);
CREATE INDEX IF NOT EXISTS songs_created_at ON songs(deleted, created_at);
CREATE INDEX IF NOT EXISTS songs_creator_at ON songs(created_by, created_at);

CREATE TABLE IF NOT EXISTS trans (
  id TEXT PRIMARY KEY,
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  memo TEXT DEFAULT '',
  rating INTEGER DEFAULT 3,
  event TEXT DEFAULT '',
  author TEXT NOT NULL,
  at INTEGER
);
CREATE INDEX IF NOT EXISTS trans_from ON trans(from_id, at);
CREATE INDEX IF NOT EXISTS trans_to ON trans(to_id, at);
CREATE INDEX IF NOT EXISTS trans_author ON trans(author, at);
CREATE INDEX IF NOT EXISTS trans_at ON trans(at);

CREATE TABLE IF NOT EXISTS stars (
  uid TEXT NOT NULL,
  trans_id TEXT NOT NULL,
  PRIMARY KEY (uid, trans_id)
);
CREATE INDEX IF NOT EXISTS stars_trans ON stars(trans_id);

CREATE TABLE IF NOT EXISTS follows (
  uid TEXT NOT NULL,
  target TEXT NOT NULL,
  PRIMARY KEY (uid, target)
);

CREATE TABLE IF NOT EXISTS hides (uid TEXT NOT NULL, trans_id TEXT NOT NULL, reason TEXT DEFAULT '', at INTEGER, PRIMARY KEY (uid, trans_id));
CREATE INDEX IF NOT EXISTS hides_trans ON hides(trans_id);
CREATE TABLE IF NOT EXISTS notifs (id TEXT PRIMARY KEY, uid TEXT NOT NULL, kind TEXT NOT NULL, trans_id TEXT, from_uid TEXT, reporter TEXT, memo TEXT DEFAULT '', at INTEGER, read INTEGER DEFAULT 0, done TEXT DEFAULT '');
CREATE INDEX IF NOT EXISTS notifs_uid ON notifs(uid, at);
CREATE INDEX IF NOT EXISTS notifs_trans ON notifs(trans_id);
CREATE TABLE IF NOT EXISTS merges (uid TEXT NOT NULL, song_id TEXT NOT NULL, into_id TEXT NOT NULL, PRIMARY KEY (uid, song_id));
