-- #201: AI warrior generation is shown only to accounts with this flag.
-- It gates the UI, not a credential: the player's own Anthropic API key
-- stays in their browser and never reaches this server. Set by hand for
-- now:  UPDATE users SET ai_enabled = TRUE WHERE username = '...';
ALTER TABLE users ADD COLUMN ai_enabled BOOLEAN NOT NULL DEFAULT FALSE;
