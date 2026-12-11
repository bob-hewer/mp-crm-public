package postgres

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/metadata"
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
		if _, err := tx.Exec(ctx, "INSERT INTO "+objectTable("Role")+"(id,"+attr("name")+","+attr("createdAt")+","+attr("updatedAt")+","+attr("createdById")+","+attr("updatedById")+") VALUES($1,'General',now(),now(),$2,$2)", metadata.GeneralRoleID, iam.SystemUserID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "INSERT INTO "+lifecycle+"(id,version) VALUES($1,1)", metadata.GeneralRoleID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "ALTER TABLE "+accountRegistration+" ADD COLUMN general_role_installed boolean NOT NULL DEFAULT true CHECK(general_role_installed)"); err != nil {
			return err
		}
	}
	var valid bool
	err := tx.QueryRow(ctx, "SELECT general_role_installed AND EXISTS(SELECT FROM "+objectTable("Role")+" r JOIN "+accountIdentities+" i USING(id) JOIN "+lifecycle+" l USING(id) WHERE r.id=$1 AND i.object_key='Role' AND l.deleted_at IS NULL AND r."+attr("createdById")+"=$2) FROM "+accountRegistration+" WHERE singleton", metadata.GeneralRoleID, iam.SystemUserID).Scan(&valid)
	if err != nil {
		return err
	}
	if !valid {
		return errors.New("factory General role was lost or replaced")
	}
	return nil
}
