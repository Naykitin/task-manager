-- The Mac app signs in as a fourth built-in OAuth client (see 0041, 0043).
-- The same private-use scheme as the iPhone app, matched exactly; the staging build uses it too.
-- ASWebAuthenticationSession hands the answer only to the app that asked, whoever else
-- claims the scheme.
INSERT OR IGNORE INTO oauth_clients (client_id, client_name, redirect_uris, first_party)
VALUES ('naykit-macos', 'Naykit for Mac', '["com.naykit.app:/oauth/callback"]', 1);
