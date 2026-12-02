-- Which version of the Terms and Privacy Policy each login accepted, and when
-- (proof of consent). Written at registration and when a login accepts a new
-- version. Deleted with the login, like the rest of its data.
CREATE TABLE IF NOT EXISTS terms_acceptances (
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  version     TEXT NOT NULL,
  accepted_at TEXT NOT NULL,
  PRIMARY KEY (user_id, version)
);
