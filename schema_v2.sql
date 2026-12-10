ALTER TABLE users ADD COLUMN notify INTEGER DEFAULT 1;
ALTER TABLE users ADD COLUMN followers_public INTEGER DEFAULT 1;
CREATE TABLE IF NOT EXISTS hides (uid TEXT NOT NULL, trans_id TEXT NOT NULL, reason TEXT DEFAULT '', at INTEGER, PRIMARY KEY (uid, trans_id));
CREATE INDEX IF NOT EXISTS hides_trans ON hides(trans_id);
CREATE TABLE IF NOT EXISTS notifs (id TEXT PRIMARY KEY, uid TEXT NOT NULL, kind TEXT NOT NULL, trans_id TEXT, from_uid TEXT, reporter TEXT, memo TEXT DEFAULT '', at INTEGER, read INTEGER DEFAULT 0, done TEXT DEFAULT '');
CREATE INDEX IF NOT EXISTS notifs_uid ON notifs(uid, at);
CREATE INDEX IF NOT EXISTS notifs_trans ON notifs(trans_id);
CREATE TABLE IF NOT EXISTS merges (uid TEXT NOT NULL, song_id TEXT NOT NULL, into_id TEXT NOT NULL, PRIMARY KEY (uid, song_id));
