package postgres

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

const pendingRoleACL = recordNamespace + ".pending_role_acl"

// Only newly created roles enter this queue. Existing installations must keep
// their grants, including explicitly empty policies, during the migration.
func reconcileRolePublication(ctx context.Context, tx pgx.Tx) error {
	var installed bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM pg_catalog.pg_attribute WHERE attrelid=$1::regclass AND attname='pending_role_acl_store' AND NOT attisdropped)`, accountRegistration).Scan(&installed); err != nil {
		return err
	}
	if !installed {
		_, err := tx.Exec(ctx, `CREATE TABLE `+pendingRoleACL+` (
    role_id uuid PRIMARY KEY REFERENCES `+accountIdentities+`(id), actor uuid NOT NULL, replay_key varchar(128));
    CREATE INDEX ON `+pendingRoleACL+` (actor,replay_key) WHERE replay_key IS NOT NULL;
    ALTER TABLE `+accountRegistration+` ADD COLUMN pending_role_acl_store oid;
    UPDATE `+accountRegistration+` SET pending_role_acl_store='`+pendingRoleACL+`'::regclass::oid WHERE singleton;
    ALTER TABLE `+accountRegistration+` ALTER COLUMN pending_role_acl_store SET NOT NULL`)
		return err
	}
	var valid bool
	if err := tx.QueryRow(ctx, "SELECT coalesce(pending_role_acl_store=pg_catalog.to_regclass($1)::oid,false) FROM "+accountRegistration+" WHERE singleton", pendingRoleACL).Scan(&valid); err != nil {
		return err
	}
	if !valid {
		return errors.New("pending role publication store was lost or replaced")
	}
	return nil
}

func (s *Service) PendingRoleKeys(ctx context.Context) (map[string]string, error) {
	var keys map[string]string
	err := pgx.BeginTxFunc(ctx, s.sessionPool, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		var exists bool
		if err := tx.QueryRow(ctx, "SELECT pg_catalog.to_regclass($1) IS NOT NULL", pendingRoleACL).Scan(&exists); err != nil || !exists {
			return err
		}
		rows, err := tx.Query(ctx, "SELECT r."+attr("key")+",r.id::text FROM "+pendingRoleACL+" p JOIN "+objectTable("Role")+" r ON r.id=p.role_id")
		if err != nil {
			return err
		}
		keys = map[string]string{}
		var key, id string
		_, err = pgx.ForEachRow(rows, []any{&key, &id}, func() error { keys[key] = id; return nil })
		return err
	})
	return keys, err
}

// While holding the same exclusive publication fence as schema changes, transfer
// only receipts from the initializing graph whose previous authorization is
// still current. A mixed operator apply invalidates receipts normally.
func completeRolePublication(ctx context.Context, tx pgx.Tx, c *metadata.Catalog, previous string, oldRev int64) error {
	entries := c.InitializedRoles()
	if len(entries) == 0 {
		return nil
	}
	newRev, err := recordACLRevision(ctx, tx)
	if err != nil {
		return err
	}
	for _, key := range sortedKeys(entries) {
		var actor string
		var replayKey *string
		err := tx.QueryRow(ctx, "DELETE FROM "+pendingRoleACL+" p USING "+objectTable("Role")+" r WHERE p.role_id=r.id AND r.id=$1 AND r."+attr("key")+"=$2 RETURNING p.actor::text,p.replay_key", entries[key], key).Scan(&actor, &replayKey)
		if errors.Is(err, pgx.ErrNoRows) {
			return metadata.ErrRevisionConflict
		}
		if err != nil {
			return err
		}
		if replayKey != nil && c.CanReplayInitializedRoles() {
			_, err = tx.Exec(ctx, "UPDATE "+recordReplays+" SET catalog_digest=$5,acl_revision=$6 WHERE actor=$1 AND replay_key=$2 AND catalog_digest=$3 AND acl_revision=$4", actor, *replayKey, previous, oldRev, c.Digest(), newRev)
			if err != nil {
				return err
			}
		}
	}
	return nil
}

type rolePublicationError struct{ cause error }

func (e *rolePublicationError) Error() string {
	return fmt.Sprintf("role record committed, publishing permissions: %v", e.cause)
}
func (e *rolePublicationError) Unwrap() error { return records.ErrUnavailable }

// PublishRoleCopy uses the same record graph as ordinary role creation.
// Its pending marker is consumed by the surrounding publication before commit.
func (s *Service) PublishRoleCopy(ctx context.Context, c *metadata.Catalog, p iam.Principal, sourceID, id string, cmd metadata.RoleCopy) error {
	next := c.WithInitializedRoles(metadata.RoleKeys{cmd.Key: id}, false)
	return s.publishCatalog(ctx, next, false, cmd.Revision, catalogOperation{}, func(ctx context.Context, tx pgx.Tx) error {
		if err := lockAdministrator(ctx, tx, p, records.ErrForbidden); err != nil {
			return err
		}
		prior := s.recordModel.Load()
		if prior == nil || prior.cat.Digest() != cmd.Revision {
			return metadata.ErrRevisionConflict
		}
		t := newRecordTx(ctx, tx, prior, p, records.GraphRules{})
		if err := t.requireActive(records.Ref{Object: "Role", ID: sourceID}); err != nil {
			return err
		}
		t.rolePublisher = true
		g := t.newGraph(records.Ref{Object: "Role", ID: id})
		if _, err := g.saveChange(records.Change{Values: map[string]any{"name": cmd.Name, "key": cmd.Key}}); err != nil {
			return recordError(err)
		}
		return t.flushHistory()
	})
}
