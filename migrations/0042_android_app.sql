-- The Android app signs in as a second built-in OAuth client (see 0041).
-- One private-use scheme redirect (RFC 8252 7.1), matched exactly. The staging build uses it
-- too: a scheme of its own, registered here, would be free for any app to claim on the
-- phones of people who only have the release build.
INSERT OR IGNORE INTO oauth_clients (client_id, client_name, redirect_uris, first_party)
VALUES ('naykit-android', 'Naykit for Android', '["com.naykit.app:/oauth/callback"]', 1);
