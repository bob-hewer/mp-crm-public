package postgres

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"mpcrm/internal/core/drafts"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

const recordReplays = recordNamespace + ".command_replays"

func reconcileRecordReplays(ctx context.Context, tx pgx.Tx) error {
	return checkRecordReplays(ctx, tx, true)
}

func checkRecordReplays(ctx context.Context, tx pgx.Tx, migrate bool) error {
	var installed bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM pg_catalog.pg_attribute
 WHERE attrelid=$1::regclass AND attname='record_replay_store' AND NOT attisdropped)`, accountRegistration).Scan(&installed); err != nil {
		return err
	}
	if !installed {
		_, err := tx.Exec(ctx, `CREATE TABLE `+recordReplays+` (
    actor uuid NOT NULL REFERENCES `+accountUsers+`(id) ON DELETE CASCADE,
    replay_key varchar(128) NOT NULL,
    fingerprint bytea NOT NULL CHECK(octet_length(fingerprint)=32),
    catalog_digest text, acl_revision bigint, actor_kind text CHECK(actor_kind IN ('user','administrator','api')),
    status smallint CONSTRAINT record_response_status CHECK(status IN (200,201,202,204)), body bytea,
    PRIMARY KEY (actor,replay_key));
  ALTER TABLE `+accountRegistration+` ADD COLUMN record_replay_store oid;
  UPDATE `+accountRegistration+` SET record_replay_store='`+recordReplays+`'::regclass::oid WHERE singleton;
  ALTER TABLE `+accountRegistration+` ALTER COLUMN record_replay_store SET NOT NULL`)
		if err != nil {
			return err
		}
	}
	var accepted bool
	if err := tx.QueryRow(ctx, `SELECT coalesce(record_replay_store=pg_catalog.to_regclass($1)::oid,false) FROM `+accountRegistration+` WHERE singleton`, recordReplays).Scan(&accepted); err != nil {
		return err
	}
	if !accepted {
		return errors.New("record command replay storage was lost or replaced")
	}
	// Earlier installations allowed only synchronous and job creation receipts.
	var upgraded bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM pg_catalog.pg_constraint
 WHERE conrelid=$1::regclass AND conname='record_response_status')`, recordReplays).Scan(&upgraded); err != nil {
		return err
	}
	if !migrate {
		if !upgraded {
			return migrationNeeded("record response status")
		}
		return nil
	}
	if !upgraded {
		_, err := tx.Exec(ctx, `ALTER TABLE `+recordReplays+` DROP CONSTRAINT command_replays_status_check,
 ADD CONSTRAINT record_response_status CHECK(status IN (200,201,202,204))`)
		if err != nil {
			return err
		}
	}
	_, err := tx.Exec(ctx, `CREATE INDEX IF NOT EXISTS record_stale_responses ON `+recordReplays+` (acl_revision,actor,replay_key) WHERE body IS NOT NULL`)
	return err
}

// Replay reserves (actor,key) before executing the mutation. A concurrent
// reservation can abort a SERIALIZABLE snapshot. Retrying in a new transaction
// sees the winner's receipt. All effects of an aborted attempt are rolled back.
func (r *RecordRepository) Replay(ctx context.Context, p iam.Principal, cmd records.ReplayCommand, execute records.Mutation) (records.MutationResponse, error) {
	if !records.ValidReplayKey(cmd.Key) || execute == nil {
		return records.MutationResponse{}, records.ErrInvalid
	}
	result, _, err := r.replayRecord(ctx, p, cmd, execute)
	return result, err
}

func draftReceiptKey(keyID, rootID string) string {
	return fmt.Sprintf("\x01draft:%s:%s", keyID, rootID)
}

// ReplayDraft has a server-owned key space outside printable HTTP replay keys.
// The revision and optional originating card are immutable for this receipt.
// The receipt remains usable if Redis expired after a successful commit.
func (r *RecordRepository) ReplayDraft(ctx context.Context, p iam.Principal, ref records.Ref, revision int64, options records.TaskDraftSave, execute records.Mutation) (records.MutationResponse, drafts.Outcome, error) {
	if !records.ValidID(ref.ID) || !metadata.ValidObjectKey(ref.Object) || revision < 1 || execute == nil {
		return records.MutationResponse{}, drafts.RolledBack, records.ErrInvalid
	}
	key := draftReceiptKey(p.KeyID, ref.ID)
	identity := fmt.Sprintf("%s/%s/%d", ref.Object, ref.ID, revision)
	if target := options.Context; target != (records.Ref{}) {
		identity += "/" + target.Object + "/" + target.ID
	}
	if options.BookingBacklog {
		identity += "/bookingBacklog"
	}
	fp := sha256.Sum256([]byte(identity))
	return r.replayRecord(ctx, p, records.ReplayCommand{Key: key, Fingerprint: fp, Object: ref.Object, Action: "create", ReadRequired: true}, execute)
}

func (r *RecordRepository) replayRecord(ctx context.Context, p iam.Principal, cmd records.ReplayCommand, execute records.Mutation) (records.MutationResponse, drafts.Outcome, error) {
	var result records.MutationResponse
	outcome := drafts.RolledBack
	var retriedUpsert bool
	err := retryRecordTransaction(ctx, r.retryCounter(cmd.Object), func(preferIndexes bool) error {
		commitAttempted, err := r.runOnce(ctx, p, preferIndexes, func(t *recordTx) error {
			var err error
			t.retriedUpsert = retriedUpsert
			result, err = t.replay(cmd, execute)
			if errors.Is(err, errUpsertRace) {
				retriedUpsert = true
			}
			return err
		})
		var published *rolePublicationError
		if err == nil || errors.As(err, &published) {
			outcome = drafts.Committed
		} else {
			outcome = replayFailureOutcome(commitAttempted, err)
		}
		return err
	})
	if err != nil {
		return records.MutationResponse{}, outcome, recordError(err)
	}
	return result, outcome, nil
}

// A callback error prevents pgx from sending COMMIT. Once it sends COMMIT,
// transport failures cannot distinguish a lost reply from a lost transaction.
func replayFailureOutcome(commitAttempted bool, err error) drafts.Outcome {
	if !commitAttempted || pgconn.SafeToRetry(err) || errors.Is(err, pgx.ErrTxCommitRollback) {
		return drafts.RolledBack
	}
	var pgErr *pgconn.PgError
	// A server rejection of COMMIT (including a deferred trigger) differs from
	// a broken session or an explicitly unknown completion. PostgreSQL sends
	// the unlocalized severity independently of the installation language.
	if errors.As(err, &pgErr) && pgErr.SeverityUnlocalized == "ERROR" &&
		!strings.HasPrefix(pgErr.Code, "08") && pgErr.Code != "40003" {
		return drafts.RolledBack
	}
	return drafts.Unknown
}

// A revoked projection must never leave the store. Even after maintenance
// drops the body, an exact browser command can prove its own completion.
func (t *recordTx) patchReceipt(cmd records.ReplayCommand, denied error) (records.MutationResponse, error) {
	if !cmd.MinimalPatchReceipt || cmd.Action != "update" || t.actor.KeyID != "" || !errors.Is(denied, records.ErrForbidden) {
		return records.MutationResponse{}, denied
	}
	var committed bool
	err := t.QueryRow(t.ctx, `SELECT EXISTS(SELECT FROM `+recordReplays+`
 WHERE actor=$1 AND replay_key=$2 AND fingerprint=$3 AND status=200 AND actor_kind IN ('user','administrator')
 AND NOT EXISTS (SELECT FROM `+pendingRoleACL+` WHERE actor=$1 AND replay_key=$2))`,
		t.actor.SubjectID, cmd.Key, cmd.Fingerprint[:]).Scan(&committed)
	if err != nil {
		return records.MutationResponse{}, err
	}
	if !committed {
		return records.MutationResponse{}, denied
	}
	return records.MutationResponse{Status: 204}, nil
}

func (t *recordTx) replay(cmd records.ReplayCommand, execute records.Mutation) (records.MutationResponse, error) {
	ctx := t.ctx
	var result records.MutationResponse
	if cmd.Action == "upsert" {
		if err := t.allowUpsert(cmd.Object); err != nil {
			return records.MutationResponse{}, err
		}
	} else if err := t.allow(cmd.Object, cmd.Action); err != nil {
		return t.patchReceipt(cmd, err)
	}
	if cmd.ReadRequired {
		if err := t.allow(cmd.Object, "read"); err != nil {
			return t.patchReceipt(cmd, err)
		}
	}
	tag, err := t.Exec(ctx, "INSERT INTO "+recordReplays+"(actor,replay_key,fingerprint) VALUES($1,$2,$3) ON CONFLICT(actor,replay_key) DO NOTHING", t.actor.SubjectID, cmd.Key, cmd.Fingerprint[:])
	if err != nil {
		return records.MutationResponse{}, err
	}
	decision, err := t.decision(cmd.Object)
	if err != nil {
		return records.MutationResponse{}, err
	}
	// Metadata can expose different fields to a human and an API subject.
	// Retyping an account keeps its UUID but invalidates that projection.
	kind := "user"
	if decision.Admin {
		kind = "administrator"
	} else if t.actor.KeyID != "" {
		kind = "api"
	}
	if tag.RowsAffected() == 0 {
		var fingerprint []byte
		var digest string
		var revision int64
		var storedKind string
		err := t.QueryRow(ctx, "SELECT fingerprint,catalog_digest,acl_revision,actor_kind,status,body FROM "+recordReplays+" WHERE actor=$1 AND replay_key=$2", t.actor.SubjectID, cmd.Key).
			Scan(&fingerprint, &digest, &revision, &storedKind, &result.Status, &result.Body)
		if err != nil {
			return records.MutationResponse{}, err
		}
		if !bytes.Equal(fingerprint, cmd.Fingerprint[:]) {
			return records.MutationResponse{}, records.ErrReplayKeyConflict
		}
		current, err := recordACLRevision(ctx, t.Tx)
		if err != nil {
			return records.MutationResponse{}, err
		}
		if digest != t.cat.Digest() || revision != current || storedKind != kind {
			return t.patchReceipt(cmd, records.ErrForbidden)
		}
		if err := t.QueryRow(ctx, "SELECT EXISTS(SELECT FROM "+pendingRoleACL+" WHERE actor=$1 AND replay_key=$2)", t.actor.SubjectID, cmd.Key).Scan(&t.pendingRoles); err != nil {
			return records.MutationResponse{}, err
		}
		if t.pendingRoles && !t.rolePublisher {
			return records.MutationResponse{}, records.ErrUnavailable
		}
		return result, nil
	}
	t.replayKey = cmd.Key
	result, err = execute(&RecordRepository{transaction: t}, t.cat)
	if err != nil {
		return records.MutationResponse{}, err
	}
	if err := t.finalizeAssignments(); err != nil {
		return records.MutationResponse{}, err
	}
	// A successful write can change ownership or remove a record. Retain
	// the post-mutation ACL revision so the command can replay itself.
	current, err := recordACLRevision(ctx, t.Tx)
	if err != nil {
		return records.MutationResponse{}, err
	}
	_, err = t.Exec(ctx, "UPDATE "+recordReplays+" SET catalog_digest=$3,acl_revision=$4,actor_kind=$5,status=$6,body=$7 WHERE actor=$1 AND replay_key=$2", t.actor.SubjectID, cmd.Key, t.cat.Digest(), current, kind, result.Status, []byte(result.Body))
	return result, err
}
