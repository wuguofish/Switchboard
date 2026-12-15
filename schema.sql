CREATE TABLE IF NOT EXISTS sessions (
    id                TEXT PRIMARY KEY,
    alias             TEXT,
    client_kind       TEXT NOT NULL DEFAULT 'claude_code',
    client_session_id TEXT,
    cwd               TEXT,
    created_at        TEXT NOT NULL,
    last_activity     TEXT NOT NULL,
    last_seen_at      TEXT,
    generation        INTEGER NOT NULL DEFAULT 1,
    owner_token       TEXT,
    owner_seen_at     TEXT,
    released_at       TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_alias_active
    ON sessions(alias)
    WHERE alias IS NOT NULL AND released_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_client_identity_active
    ON sessions(client_kind, client_session_id)
    WHERE client_session_id IS NOT NULL AND released_at IS NULL;

CREATE TABLE IF NOT EXISTS messages (
    id            TEXT PRIMARY KEY,
    sender_id     TEXT NOT NULL,
    recipient_id  TEXT NOT NULL,
    broadcast_id  TEXT,
    reply_to      TEXT,
    content       TEXT NOT NULL,
    created_at    TEXT NOT NULL,
    read_at       TEXT,
    -- 1 when the mail came in through POST /external/send, where the sender
    -- is whatever name the caller typed.
    via_external_send INTEGER NOT NULL DEFAULT 0,
    -- Peer-reported sender client_kind supplied via POST /external/send for
    -- cross-machine `<peer>:<alias>` mail; NULL otherwise.
    from_kind     TEXT,
    FOREIGN KEY (sender_id)    REFERENCES sessions(id),
    FOREIGN KEY (recipient_id) REFERENCES sessions(id)
);

-- One status line per alias, kept after the session goes offline so whoever
-- takes over the name can read it. last_seen_at is when the alias was last
-- held by an active session; retention clears rows 7 days after that.
CREATE TABLE IF NOT EXISTS session_status (
    alias         TEXT PRIMARY KEY,
    status        TEXT NOT NULL,
    updated_at    TEXT NOT NULL,
    last_seen_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_recipient_unread
    ON messages(recipient_id, read_at) WHERE read_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_messages_broadcast
    ON messages(broadcast_id) WHERE broadcast_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(sender_id);
