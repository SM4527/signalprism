-- 0.6.1 (Part 7): a Table II (derivative table) code P line of an equity class that converts into another class of the
-- issuer's common stock (Berkshire Class A) counts as a purchase. `convertible_buy` marks such a line at ingest, so
-- rebuilds from stored lines and the audit list agree with the parser. `security_class` is the class a new signal's buys
-- name ("Class A"), NULL when the title names none. No backfill of either on old rows.
ALTER TABLE transaction_line ADD COLUMN convertible_buy INTEGER NOT NULL DEFAULT 0;
ALTER TABLE signal ADD COLUMN security_class TEXT;
