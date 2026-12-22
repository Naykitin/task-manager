-- The Android app signs in as a second built-in OAuth client (see 0041).
-- Private-use scheme redirects (RFC 8252 7.1), matched exactly: the release build and the
-- staging build, which has its own application id so both can be installed side by side.
INSERT OR IGNORE INTO oauth_clients (client_id, client_name, redirect_uris, first_party)
VALUES ('naykit-android', 'Naykit for Android', '["com.naykit.app:/oauth/callback","com.naykit.app.staging:/oauth/callback"]', 1);
