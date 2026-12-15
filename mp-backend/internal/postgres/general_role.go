package postgres

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/schema"
	"mpcrm/internal/iam"
)

// General is a normal Role record for grants and memberships. Its stable ID is
// reserved by the factory. A missing or replaced seed after installation must
// be diagnosed, never recreated or claimed from an existing customer record.
func reconcileGeneralRole(ctx context.Context, tx pgx.Tx) error {
	var installed bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM pg_catalog.pg_attribute WHERE attrelid=$1::regclass AND attname='general_role_installed' AND NOT attisdropped)`, accountRegistration).Scan(&installed); err != nil {
		return err
	}
	if !installed {
		if _, err := tx.Exec(ctx, "INSERT INTO "+accountIdentities+"(id,object_key) VALUES($1,'Role')", metadata.GeneralRoleID); err != nil {
			return fmt.Errorf("reserve factory General role identity: %w", err)
		}
		if _, err := tx.Exec(ctx, "INSERT INTO "+objectTable("Role")+"(id,"+attr("key")+","+attr("name")+","+attr("createdAt")+","+attr("updatedAt")+","+attr("createdById")+","+attr("updatedById")+") VALUES($1,$3,'General',now(),now(),$2,$2)", metadata.GeneralRoleID, iam.SystemUserID, metadata.GeneralRoleKey); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "INSERT INTO "+lifecycle+"(id,version) VALUES($1,1)", metadata.GeneralRoleID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "ALTER TABLE "+accountRegistration+" ADD COLUMN general_role_installed boolean NOT NULL DEFAULT true CHECK(general_role_installed)"); err != nil {
			return err
		}
	}
	keysInstalled, err := roleKeysInstalled(ctx, tx)
	if err != nil {
		return err
	}
	if !keysInstalled {
		_, missing, err := loadRoleKeys(ctx, tx, true, false)
		if err != nil {
			return err
		}
		if len(missing) != 0 {
			ids, keys := make([]string, 0, len(missing)), make([]string, 0, len(missing))
			for id, key := range missing {
				ids, keys = append(ids, id), append(keys, key)
			}
			if _, err := tx.Exec(ctx, "UPDATE "+objectTable("Role")+" r SET "+attr("key")+"=backfill.key FROM ROWS FROM (pg_catalog.unnest($1::uuid[]), pg_catalog.unnest($2::text[])) AS backfill(id,key) WHERE r.id=backfill.id", ids, keys); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, "ALTER TABLE "+accountRegistration+" ADD COLUMN role_keys_installed boolean NOT NULL DEFAULT true CHECK(role_keys_installed)"); err != nil {
			return err
		}
	}
	return verifyGeneralRole(ctx, tx)
}

func verifyGeneralRole(ctx context.Context, tx pgx.Tx) error {
	var valid bool
	err := tx.QueryRow(ctx, "SELECT general_role_installed AND EXISTS(SELECT FROM "+objectTable("Role")+" r JOIN "+accountIdentities+" i USING(id) JOIN "+lifecycle+" l USING(id) WHERE r.id=$1 AND r."+attr("key")+"=$3 AND i.object_key='Role' AND l.deleted_at IS NULL AND r."+attr("createdById")+"=$2) FROM "+accountRegistration+" WHERE singleton", metadata.GeneralRoleID, iam.SystemUserID, metadata.GeneralRoleKey).Scan(&valid)
	if err != nil {
		return err
	}
	if !valid {
		return errors.New("factory General role was lost or replaced")
	}
	return nil
}

func roleKeysInstalled(ctx context.Context, tx pgx.Tx) (bool, error) {
	var installed bool
	err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM pg_catalog.pg_attribute
WHERE attrelid=pg_catalog.to_regclass($1) AND attname='role_keys_installed' AND NOT attisdropped)`, accountRegistration).Scan(&installed)
	return installed, err
}

// RoleKeys resolves ACL source keys before publication. Old catalogs have no key
// column yet. Predict their backfill under the same publication fence as other
// metadata readers, including archived roles because they still own their keys.
func (s *Service) RoleKeys(ctx context.Context) (map[string]string, error) {
	var keys map[string]string
	err := pgx.BeginTxFunc(ctx, s.sessionPool, pgx.TxOptions{AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		var published bool
		if err := tx.QueryRow(ctx, `SELECT pg_catalog.to_regclass('mpcrm_data.publication_state') IS NOT NULL`).Scan(&published); err != nil || !published {
			return err
		}
		if _, err := tx.Exec(ctx, `LOCK TABLE ONLY mpcrm_data.publication_state IN SHARE MODE`); err != nil {
			return err
		}
		var roles, keyColumn bool
		if err := tx.QueryRow(ctx, `SELECT pg_catalog.to_regclass($1) IS NOT NULL, EXISTS
(SELECT FROM pg_catalog.pg_attribute WHERE attrelid=pg_catalog.to_regclass($1) AND attname=$2 AND NOT attisdropped)`, objectTable("Role"), schema.AttributeColumn("key")).Scan(&roles, &keyColumn); err != nil || !roles {
			return err
		}
		installed, err := roleKeysInstalled(ctx, tx)
		if err != nil {
			return err
		}
		keys, _, err = loadRoleKeys(ctx, tx, keyColumn, installed)
		return err
	})
	return keys, err
}

// Both the file decoder and the SQL backfill use this allocation. Reserve every
// assigned key before allocating any missing ones so a customer's existing key
// wins even when it happens to match a generated key for another role.
func loadRoleKeys(ctx context.Context, tx pgx.Tx, keyColumn, installed bool) (keys, backfill map[string]string, err error) {
	column := "NULL::text"
	if keyColumn {
		column = attr("key")
	}
	rows, err := tx.Query(ctx, "SELECT id::text,"+column+" FROM "+objectTable("Role")+" ORDER BY id")
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	keys = make(map[string]string)
	var missing []string
	for rows.Next() {
		var id string
		var key *string
		if err := rows.Scan(&id, &key); err != nil {
			return nil, nil, err
		}
		if key == nil {
			if installed {
				return nil, nil, fmt.Errorf("installed role %s is missing its key", id)
			}
			missing = append(missing, id)
			continue
		}
		if !metadata.ValidRoleKey(*key) {
			return nil, nil, fmt.Errorf("role %s has a key that is invalid for ACL files", id)
		}
		if (*key == metadata.GeneralRoleKey) != (id == metadata.GeneralRoleID) {
			return nil, nil, fmt.Errorf("role %s conflicts with the factory General role key", id)
		}
		if _, exists := keys[*key]; exists {
			return nil, nil, fmt.Errorf("multiple roles claim key %q", *key)
		}
		keys[*key] = id
	}
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	backfill = make(map[string]string, len(missing))
	for _, id := range missing {
		key := metadata.GeneralRoleKey
		if id != metadata.GeneralRoleID {
			base := "role" + strings.ReplaceAll(id, "-", "")
			key = base
			for i := 1; keys[key] != ""; i++ {
				key = base + strconv.Itoa(i)
			}
		}
		keys[key], backfill[id] = id, key
	}
	return keys, backfill, nil
}
