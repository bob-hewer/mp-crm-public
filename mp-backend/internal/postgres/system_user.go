package postgres

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/schema"
	"mpcrm/internal/iam"
	"mpcrm/internal/migrations"
)

// reconcileSystemUser runs inside the metadata migration transaction. Only
// a fresh installation creates the identity; replays must surface loss or damage.
func reconcileSystemUser(ctx context.Context, tx pgx.Tx, first bool) error {
	identities := pgx.Identifier{migrations.Namespace, schema.IdentityTable}.Sanitize()
	users := pgx.Identifier{migrations.Namespace, schema.ObjectTable("User")}.Sanitize()
	column := schema.AttributeColumn // only factory-owned logical names enter these queries

	if first {
		if _, err := tx.Exec(ctx, "INSERT INTO "+identities+" (id, object_key) VALUES ($1, 'User')", iam.SystemUserID); err != nil {
			return fmt.Errorf("create System record identity: %w", err)
		}
		columns := []string{"id", column("name"), column("userType"), column("createdAt"), column("updatedAt"), column("createdById"), column("updatedById")}
		_, err := tx.Exec(ctx, "INSERT INTO "+users+" ("+strings.Join(columns, ",")+") VALUES ($1, 'System', 'system', now(), now(), $1, $1)", iam.SystemUserID)
		if err != nil {
			return fmt.Errorf("create System user: %w", err)
		}
	}

	// Count both the reserved ID and every system identity. A substituted or
	// second actor must not be accepted, even when the expected row still exists.
	expected := []string{
		"u.id=$1", "i.object_key='User'",
		column("name") + "='System'", column("userType") + "='system'",
		column("login") + " IS NULL", column("passwordHash") + " IS NULL",
		column("createdById") + "=u.id", column("updatedById") + "=u.id",
		column("createdAt") + "=" + column("updatedAt"), "isfinite(" + column("createdAt") + ")",
	}
	query := "SELECT count(*)=1 AND count(*) FILTER (WHERE " + strings.Join(expected, " AND ") + ")=1" +
		" FROM " + users + " u LEFT JOIN " + identities + " i ON i.id=u.id" +
		" WHERE u.id=$1 OR " + column("userType") + "='system'"
	var valid bool
	if err := tx.QueryRow(ctx, query, iam.SystemUserID).Scan(&valid); err != nil {
		return fmt.Errorf("verify System user: %w", err)
	}
	if !valid {
		return errors.New("System identity is missing, duplicated or inconsistent with the factory definition")
	}
	return nil
}
