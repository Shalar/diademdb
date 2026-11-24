-- Runs once on first start of the test MariaDB container.
-- `diadem` (from MARIADB_USER) already has ALL on `diadem`.*; also let it create and drop
-- per-test databases named `diadem_*`, so migration tests can start from an empty database.
GRANT ALL PRIVILEGES ON `diadem\_%`.* TO 'diadem'@'%';

-- A login that can read but cannot create tables: used by the permissions-check tests.
CREATE USER 'diadem_readonly'@'%' IDENTIFIED BY 'readonly_test_pw';
GRANT SELECT ON `diadem`.* TO 'diadem_readonly'@'%';

FLUSH PRIVILEGES;
