CREATE INDEX IF NOT EXISTS songs_created_at ON songs(deleted, created_at);
CREATE INDEX IF NOT EXISTS songs_creator_at ON songs(created_by, created_at);
