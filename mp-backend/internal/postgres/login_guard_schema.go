package postgres

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
)

const (
	loginIPs    = accountNamespace + ".login_ip_attempts"
	loginNames  = accountNamespace + ".login_name_attempts"
	loginResets = accountNamespace + ".login_ip_resets"
)

// A marker on the established installation distinguishes an upgrade from
// storage loss. Recreating the IP table would silently lift permanent bans.
func reconcileLoginGuard(ctx context.Context, tx pgx.Tx) error {
	var installed bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM pg_catalog.pg_attribute
 WHERE attrelid=$1::regclass AND attname='login_guard_stores' AND NOT attisdropped)`, accountRegistration).Scan(&installed); err != nil {
		return err
	}
	if !installed {
		_, err := tx.Exec(ctx, `CREATE TABLE `+loginIPs+` (
  address inet PRIMARY KEY CHECK(masklen(address)=CASE family(address) WHEN 4 THEN 32 ELSE 128 END),
  failures integer NOT NULL CHECK(failures>=0),stage integer NOT NULL CHECK(stage BETWEEN 0 AND 3),blocked_until timestamptz);
  CREATE TABLE `+loginNames+` (digest bytea PRIMARY KEY CHECK(octet_length(digest)=32),
  failures integer NOT NULL CHECK(failures>=0),blocked_until timestamptz);
  CREATE TABLE `+loginResets+` (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  reset_at timestamptz NOT NULL DEFAULT clock_timestamp(), address inet NOT NULL, actor uuid,
  previous_stage integer NOT NULL, previous_failures integer NOT NULL, previous_until timestamptz);
  ALTER TABLE `+accountRegistration+` ADD COLUMN login_guard_stores oid[];
  UPDATE `+accountRegistration+` SET login_guard_stores=ARRAY['`+loginIPs+`'::regclass::oid,
   '`+loginNames+`'::regclass::oid,'`+loginResets+`'::regclass::oid] WHERE singleton;
  ALTER TABLE `+accountRegistration+` ALTER COLUMN login_guard_stores SET NOT NULL`)
		if err != nil {
			return err
		}
	}
	var valid bool
	if err := tx.QueryRow(ctx, `SELECT login_guard_stores=ARRAY[pg_catalog.to_regclass($1)::oid,
 pg_catalog.to_regclass($2)::oid,pg_catalog.to_regclass($3)::oid] FROM `+accountRegistration+` WHERE singleton`, loginIPs, loginNames, loginResets).Scan(&valid); err != nil {
		return err
	}
	if !valid {
		return errors.New("login limits or reset history store missing or replaced")
	}
	return nil
}
