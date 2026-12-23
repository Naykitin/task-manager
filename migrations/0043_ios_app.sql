-- The iPhone and iPad app signs in as a third built-in OAuth client (see 0041, 0042).
-- The same private-use scheme as Android, matched exactly; the staging build uses it too.
-- ASWebAuthenticationSession hands the answer only to the app that asked, whoever else
-- claims the scheme.
INSERT OR IGNORE INTO oauth_clients (client_id, client_name, redirect_uris, first_party)
VALUES ('naykit-ios', 'Naykit for iOS', '["com.naykit.app:/oauth/callback"]', 1);
