package postgres

import (
	"context"
	"errors"
	"reflect"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// Previous installations stored configuration in these two private tables.
// Only the one-time importer uses them. New installations never create them.
const aclObjects = recordNamespace + ".object_acl"
const aclGrants = recordNamespace + ".role_grants"

func legacyPolicies(ctx context.Context, tx pgx.Tx) (map[string]records.ObjectACL, error) {
	var markers, tables int
	if err := tx.QueryRow(ctx, `SELECT
 (SELECT count(*) FROM pg_catalog.pg_attribute WHERE attrelid=$1::regclass
    AND attname IN ('acl_object_store','acl_grant_store') AND NOT attisdropped),
 pg_catalog.num_nonnulls(pg_catalog.to_regclass($2),pg_catalog.to_regclass($3))`, accountRegistration, aclObjects, aclGrants).Scan(&markers, &tables); err != nil {
		return nil, err
	}
	if markers == 0 && tables == 0 {
		return nil, nil
	}
	if markers != 2 || tables != 2 {
		return nil, errors.New("incomplete legacy record ACL storage")
	}
	var intact bool
	if err := tx.QueryRow(ctx, `SELECT acl_object_store=$1::regclass::oid AND acl_grant_store=$2::regclass::oid AND acl_revision>0 FROM `+accountRegistration+` WHERE singleton`, aclObjects, aclGrants).Scan(&intact); err != nil {
		return nil, err
	}
	if !intact {
		return nil, errors.New("legacy record ACL storage was replaced")
	}
	rows, err := tx.Query(ctx, `SELECT o.object_key,o.owner_field,o.group_field,coalesce(
 (SELECT jsonb_agg(jsonb_build_object('roleId',g.role_id,'action',g.action,'scope',g.scope,'fields',g.fields,
    'fieldAccess',g.field_access,'attributeAccess',g.attribute_access) ORDER BY g.role_id,g.action,g.scope)
  FROM `+aclGrants+` g WHERE g.object_key=o.object_key),'[]'::jsonb) FROM `+aclObjects+` o`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]records.ObjectACL{}
	for rows.Next() {
		var key string
		var acl records.ObjectACL
		if err := rows.Scan(&key, &acl.OwnerField, &acl.GroupField, &acl.Grants); err != nil {
			return nil, err
		}
		out[key] = acl
	}
	return out, rows.Err()
}

// LegacyRecordACL returns nil for fresh or migrated installations. The final
// comparison takes place in the publishing transaction. A concurrent change
// cannot be lost between this read and installation of the exported files.
func (s *Service) LegacyRecordACL(ctx context.Context) (map[string]records.ObjectACL, error) {
	var out map[string]records.ObjectACL
	err := pgx.BeginFunc(ctx, s.sessionPool, func(tx pgx.Tx) error {
		var exists bool
		if err := tx.QueryRow(ctx, `SELECT pg_catalog.to_regclass($1) IS NOT NULL`, accountRegistration).Scan(&exists); err != nil || !exists {
			return err
		}
		if _, err := tx.Exec(ctx, `LOCK TABLE ONLY mpcrm_data.publication_state IN SHARE MODE`); err != nil {
			return err
		}
		var err error
		out, err = legacyPolicies(ctx, tx)
		return err
	})
	return out, err
}

func ensureRecordACL(ctx context.Context, tx pgx.Tx, c *metadata.Catalog) error {
	legacy, err := legacyPolicies(ctx, tx)
	if err != nil {
		return err
	}
	if legacy != nil {
		for key, previous := range legacy {
			current, ok := c.ObjectACL(key)
			if !ok || !reflect.DeepEqual(metadata.CanonicalACL(current), metadata.CanonicalACL(metadata.NormalizeLegacyACL(previous, current))) {
				return errors.New("file ACL does not match the legacy record ACL; publication cancelled")
			}
		}
		// Record traffic (including old policy writers) uses the conflicting
		// SHARE publication fence. Remove both old stores only with the verified
		// new catalog. Rollback preserves the complete legacy installation.
		if _, err := tx.Exec(ctx, "DROP TABLE "+aclGrants+", "+aclObjects+"; ALTER TABLE "+accountRegistration+" DROP COLUMN acl_object_store, DROP COLUMN acl_grant_store"); err != nil {
			return err
		}
		return nil
	}
	var revision bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM pg_catalog.pg_attribute WHERE attrelid=$1::regclass AND attname='acl_revision' AND NOT attisdropped)`, accountRegistration).Scan(&revision); err != nil {
		return err
	}
	if !revision {
		_, err := tx.Exec(ctx, `ALTER TABLE `+accountRegistration+` ADD COLUMN acl_revision bigint NOT NULL DEFAULT 1 CHECK(acl_revision>0);
 CREATE INDEX acl_role_users_by_user ON `+edgeTable("Role", "users")+` (target_id,source_id);
 CREATE INDEX acl_group_users_by_user ON `+edgeTable("Group", "users")+` (target_id,source_id)`)
		return err
	}
	_, err = recordACLRevision(ctx, tx)
	return err
}
