package migrations

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/schema"
)

// LockSystem takes the same fence as normal metadata publication. A transfer
// cannot adopt an unverified database, discard an in-flight schema migration
// or run concurrently with a record writer.
func LockSystem(ctx context.Context, tx pgx.Tx, expected string) (schema.Model, error) {
	if err := lockPublication(ctx, tx); err != nil {
		return schema.Model{}, err
	}
	prior, err := loadBaseline(ctx, tx, true)
	if err != nil {
		return schema.Model{}, err
	}
	if !prior.exists || prior.digest != expected || prior.model.Stage != nil {
		return schema.Model{}, ErrPublicationConflict
	}
	return prior.model, nil
}

// ReplaceSystem runs after the caller has checked the loss receipt and
// detached private rows. Only locally compiled publications supply DDL.
// Keep the identity and User primary keys in place: IAM and history reference
// these relations by OID. Never cascade into a foreign schema.
func ReplaceSystem(ctx context.Context, tx pgx.Tx, prior schema.Model, p schema.Publication, load func() error) (string, error) {
	user := schema.ObjectTable("User")
	var drop []string
	for _, name := range sortedKeys(prior.Tables) {
		if name != schema.IdentityTable && name != user {
			drop = append(drop, qualified(name))
		}
	}
	var columns []string
	for _, name := range sortedKeys(prior.Tables[user]) {
		columns = append(columns, "DROP COLUMN "+quoted(name))
	}
	if _, err := tx.Exec(ctx, "ALTER TABLE "+qualified(user)+" "+strings.Join(columns, ", ")); err != nil {
		return "", err
	}
	if len(drop) > 0 {
		if _, err := tx.Exec(ctx, "DROP TABLE "+strings.Join(drop, ", ")); err != nil {
			return "", err
		}
	}
	if _, err := tx.Exec(ctx, "DELETE FROM "+qualified(user)+"; DELETE FROM "+qualified(schema.IdentityTable)); err != nil {
		return "", err
	}
	base := schema.Model{
		Version:    p.Model.Version,
		Tables:     map[string]map[string]string{schema.IdentityTable: prior.Tables[schema.IdentityTable], user: {}},
		Required:   map[string][]string{schema.IdentityTable: prior.Required[schema.IdentityTable]},
		References: map[string]map[string]string{user: {"id": schema.IdentityTable}},
	}
	steps, err := plan(base, p.Model)
	if err != nil {
		return "", err
	}
	// Cycles (including TaskBoard and TaskList) must be loaded as a whole.
	// Install and validate all generated FKs against the final data before
	// publishing. No trigger or constraint is disabled on the host.
	var references []string
	for _, step := range steps {
		if strings.Contains(step.sql, " ADD FOREIGN KEY ") {
			references = append(references, step.sql)
			continue
		}
		if _, err := tx.Exec(ctx, step.sql); err != nil {
			return "", err
		}
	}
	if err := load(); err != nil {
		return "", err
	}
	for _, sql := range references {
		if _, err := tx.Exec(ctx, sql); err != nil {
			return "", err
		}
	}
	fingerprint, err := verifyCatalog(ctx, tx, p.Model)
	if err != nil {
		return "", err
	}
	model, err := json.Marshal(p.Model)
	if err != nil {
		return "", err
	}
	digest := digestOf(p.Definition)
	tag, err := tx.Exec(ctx, "UPDATE mpcrm_data.publication_state SET digest=$1,definition=$2::json,model=$3::jsonb,catalog_fingerprint=$4 WHERE singleton AND digest=$5", digest, string(p.Definition), string(model), fingerprint, p.Expected)
	if err != nil {
		return "", err
	}
	if tag.RowsAffected() != 1 {
		return "", ErrPublicationConflict
	}
	return digest, nil
}
