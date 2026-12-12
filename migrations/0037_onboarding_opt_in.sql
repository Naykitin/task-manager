-- Getting-started emails become opt-in (legal register row 30): a box at sign-up,
-- unticked by default. Rows written while they were opt-out (0036: default on) never
-- recorded a choice, so they go back to off. Only staging ever had them on; production
-- runs this right after 0036 and changes nothing. Data only: no schema change.
UPDATE email_prefs SET onboarding_tips = 0;
