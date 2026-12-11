package migrations

import (
	"context"

	"github.com/jackc/pgx/v5"
)

// RecordPublication takes the publication fence before the transaction obtains
// its first MVCC snapshot. SHARE conflicts with the publisher's SHARE ROW
// EXCLUSIVE, but permits other readers and writers of ordinary CRM records.
func RecordPublication(ctx context.Context, tx pgx.Tx) (string, error) {
	if _, err := tx.Exec(ctx, "LOCK TABLE ONLY mpcrm_data.publication_state IN SHARE MODE"); err != nil {
		return "", err
	}
	var d string
	err := tx.QueryRow(ctx, "SELECT digest FROM mpcrm_data.publication_state WHERE singleton").Scan(&d)
	return d, err
}
