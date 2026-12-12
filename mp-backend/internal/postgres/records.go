package postgres

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"math/rand/v2"
	"slices"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
	"mpcrm/internal/iam"
	"mpcrm/internal/migrations"
)

const lifecycle = recordNamespace + ".lifecycle"

// Keep technical record state outside the metadata-owned model. Adding this
// store can upgrade the previous release without changing the catalog digest.
func reconcileRecordStore(ctx context.Context, tx pgx.Tx) error {
	var present bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM pg_catalog.pg_attribute WHERE attrelid=$1::regclass AND attname='record_lifecycle_store' AND NOT attisdropped)`, accountRegistration).Scan(&present); err != nil {
		return err
	}
	if !present {
		if _, err := tx.Exec(ctx, `CREATE SCHEMA `+recordNamespace+`;
CREATE TABLE `+lifecycle+`(id uuid PRIMARY KEY REFERENCES `+accountIdentities+`(id) ON DELETE CASCADE, version bigint NOT NULL CHECK(version>0), deleted_at timestamptz);
INSERT INTO `+lifecycle+` (id,version) SELECT id,1 FROM `+accountIdentities+` WHERE object_key<>'User';
ALTER TABLE `+accountRegistration+` ADD COLUMN record_lifecycle_store oid;
UPDATE `+accountRegistration+` SET record_lifecycle_store='`+lifecycle+`'::regclass::oid WHERE singleton;
ALTER TABLE `+accountRegistration+` ALTER COLUMN record_lifecycle_store SET NOT NULL`); err != nil {
			return err
		}
	}
	// Fail closed on loss or partial restoration. A missing lifecycle row must
	// never reactivate a trashed business record.
	var accepted bool
	if err := tx.QueryRow(ctx, `SELECT coalesce(record_lifecycle_store=pg_catalog.to_regclass($1)::oid,false) FROM `+accountRegistration+` WHERE singleton`, lifecycle).Scan(&accepted); err != nil {
		return err
	}
	if !accepted {
		return errors.New("record lifecycle storage was lost or replaced")
	}
	var missing bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM `+accountIdentities+` i LEFT JOIN `+lifecycle+` l ON l.id=i.id WHERE i.object_key<>'User' AND (l.version IS NULL OR l.version<1))`).Scan(&missing); err != nil {
		return err
	}
	if missing {
		return errors.New("incomplete record lifecycle storage")
	}
	if err := reconcileRecordReplays(ctx, tx); err != nil {
		return err
	}
	return reconcileRolePublication(ctx, tx)
}

type RecordRepository struct {
	publishRoles func(context.Context) error
	rules        records.GraphRules
	transaction  *recordTx
	pool         *pgxpool.Pool
	snapshot     func() *metadata.Catalog
	models       *atomic.Pointer[recordModel]
}
type recordModel struct {
	compositeKeys map[string][]schema.CompositeKey
	dynamic       expressions.RulePlan
	ruleError     error
	calculations  []calculationStep
	cat           *metadata.Catalog
	defs          metadata.Definitions
	projector     *records.Projector
	decoder       *records.CommandDecoder
	retries       map[string]*atomic.Int64
}

func newRecordModel(c *metadata.Catalog) *recordModel {
	keys := make(map[string][]schema.CompositeKey)
	retries := make(map[string]*atomic.Int64)
	for object := range c.RecordObjects() {
		retries[object] = new(atomic.Int64)
		if groups := schema.CompositeKeys(c, object); len(groups) > 0 {
			keys[object] = groups
		}
	}
	plan, err := expressions.CompileRules(c)
	return &recordModel{dynamic: plan, ruleError: err,
		cat: c, defs: c.Definitions(), retries: retries, compositeKeys: keys, calculations: calculationPlan(c),
		projector: records.NewProjector(c),
		decoder:   records.NewCommandDecoder(c),
	}
}

// PrepareRecordModel runs under the catalog publisher's activation lock,
// including when a committed catalog is recovered after a lost commit reply.
func (s *Service) PrepareRecordModel(c *metadata.Catalog) {
	if model := s.recordModel.Load(); model == nil || model.cat.Digest() != c.Digest() {
		s.recordModel.Store(newRecordModel(c))
	}
}

func (r *RecordRepository) modelFor(c *metadata.Catalog) *recordModel {
	if m := r.models.Load(); m != nil && m.cat.Digest() == c.Digest() {
		return m
	}
	return nil
}

func (s *Service) Records(snapshot func() *metadata.Catalog) *RecordRepository {
	// A reader-only pool may attach to an already active publication.
	if s.recordModel.Load() == nil {
		if c := snapshot(); c != nil {
			s.recordModel.CompareAndSwap(nil, newRecordModel(c))
		}
	}
	return &RecordRepository{pool: s.sessionPool, snapshot: snapshot, models: &s.recordModel}
}

// WithRolePublication binds the installation's publisher. Without it a Role
// creation fails in the record transaction, before it can create an identity.
func (r *RecordRepository) WithRolePublication(publish func(context.Context) error) *RecordRepository {
	next := *r
	next.publishRoles = publish
	return &next
}

type recordTx struct {
	rolePublisher        bool
	pendingRoles         bool
	deferRolePublication bool
	replayKey            string
	rules                records.GraphRules
	afterCommit          []func()
	pgx.Tx
	ctx context.Context
	*recordModel
	actor       iam.Principal
	membership  *access.Membership
	permissions map[[2]string]bool
	decisions   map[string]metadata.RecordAccess
}

func (r *RecordRepository) run(ctx context.Context, p iam.Principal, op func(*recordTx) error) error {
	if r.transaction != nil {
		return op(r.transaction)
	}
	return recordError(r.runOnce(ctx, p, false, op))
}

const maxRecordAttempts = 7

func (r *RecordRepository) retryCounter(object string) *atomic.Int64 {
	if model := r.models.Load(); model != nil {
		return model.retries[object]
	}
	return nil
}

// A graph or record mutation can be rebuilt from its command after PostgreSQL
// aborts it. A nested mutation belongs to the enclosing replay or bulk transaction.
// Other run callers can consume streams or accumulate results across SQL reads.
func (r *RecordRepository) runMutation(ctx context.Context, p iam.Principal, object string, op func(*recordTx) error) error {
	if r.transaction != nil {
		return op(r.transaction)
	}
	err := retryRecordTransaction(ctx, r.retryCounter(object), func(preferIndexes bool) error {
		return r.runOnce(ctx, p, preferIndexes, op)
	})
	return recordError(err)
}

func retryRecordTransaction(ctx context.Context, retries *atomic.Int64, run func(bool) error) error {
	var signaled bool
	for attempt := 1; ; attempt++ {
		err := run(retries != nil && retries.Load() > 0)
		var cause *pgconn.PgError
		if attempt == maxRecordAttempts || !errors.As(err, &cause) || (cause.Code != "40001" && cause.Code != "40P01") {
			return err
		}
		// Include new writers of this root type while a failed command is
		// backing off. Otherwise they can repeatedly scan the entire table
		// and invalidate even an indexed retry.
		if cause.Code == "40001" && retries != nil && !signaled {
			retries.Add(1)
			defer retries.Add(-1)
			signaled = true
		}
		// Desynchronize writers contending on the same predicate. No connection
		// or locks are held while waiting for the next serializable snapshot.
		window := (3 * time.Millisecond) << (attempt - 1)
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(window + rand.N(window)):
		}
	}
}

func (r *RecordRepository) runOnce(ctx context.Context, p iam.Principal, preferIndexes bool, op func(*recordTx) error) error {
	var t *recordTx
	err := pgx.BeginTxFunc(ctx, r.pool, pgx.TxOptions{IsoLevel: pgx.Serializable}, func(tx pgx.Tx) error {
		digest, err := migrations.RecordPublication(ctx, tx)
		if err != nil {
			return err
		}
		c := r.snapshot()
		if c == nil || c.Digest() != digest {
			return records.ErrUnavailable
		}
		model := r.modelFor(c)
		if model == nil {
			return records.ErrUnavailable
		}
		if preferIndexes {
			// Sequential scans take relation-wide SIREAD locks. Replan with
			// the actual IDs so a cached generic plan cannot defeat the hint.
			if _, err := tx.Exec(ctx, "SET LOCAL plan_cache_mode = force_custom_plan; SET LOCAL enable_seqscan = off"); err != nil {
				return err
			}
		}
		t = &recordTx{rolePublisher: r.publishRoles != nil, Tx: tx, ctx: ctx, recordModel: model, actor: p, rules: r.rules, permissions: make(map[[2]string]bool), decisions: make(map[string]metadata.RecordAccess)}
		return op(t)
	})
	if err == nil {
		for _, notify := range t.afterCommit {
			notify()
		}
		if t.pendingRoles && !t.deferRolePublication {
			if err := r.publishRoles(ctx); err != nil {
				return &rolePublicationError{cause: err}
			}
		}

	}
	return err
}

func recordError(err error) error {
	var cause *pgconn.PgError
	if errors.As(err, &cause) {
		switch cause.Code {
		case "40001", "40P01", "23505":
			return fmt.Errorf("%w: concurrent or conflicting record change", records.ErrConflict)
		case "23502", "23503", "23514", "22003", "22007", "22008", "22P02":
			return fmt.Errorf("%w: stored value does not satisfy the field definition", records.ErrInvalid)
		}
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return records.ErrNotFound
	}
	return err
}
func (t *recordTx) allow(object, action string) error {
	if _, ok := t.defs.Objects[object]; !ok || !t.cat.ObjectUse(object).Visible {
		return records.ErrNotFound
	}
	if object == "User" && action != "read" {
		return records.ErrForbidden
	}
	if t.permissions[[2]string{object, action}] {
		return nil
	}
	if err := t.authorizeRecord(object, action); err != nil {
		return err
	}
	d, err := t.decision(object)
	if err != nil {
		return err
	}
	if !d.AllowsObject(object, action) {
		return records.ErrForbidden
	}
	t.permissions[[2]string{object, action}] = true
	return nil
}
func objectTable(object string) string {
	return pgx.Identifier{migrations.Namespace, schema.ObjectTable(object)}.Sanitize()
}
func attr(key string) string { return pgx.Identifier{schema.AttributeColumn(key)}.Sanitize() }
func edgeTable(object, field string) string {
	return pgx.Identifier{migrations.Namespace, schema.RelationTable(object, field)}.Sanitize()
}
func activeClause(object string) string {
	if object == "User" {
		return "l.deleted_at IS NULL"
	}
	return "l.version IS NOT NULL AND l.deleted_at IS NULL"
}
func (r *RecordRepository) Get(ctx context.Context, p iam.Principal, object, id string) (records.Row, error) {
	var row records.Row
	err := r.run(ctx, p, func(t *recordTx) error {
		var err error
		ref := records.Ref{Object: object, ID: id}
		row, err = t.readRecord(ref, true)
		return err
	})
	if err != nil {
		return records.Row{}, err
	}
	return row, nil
}
func (r *RecordRepository) List(ctx context.Context, p iam.Principal, object string, limit, offset int) ([]records.Row, error) {
	if limit < 1 || limit > 100 || offset < 0 {
		return nil, records.ErrInvalid
	}
	out := []records.Row{}
	err := r.run(ctx, p, func(t *recordTx) error {
		var err error
		out, err = t.projectSelection(object, nil, limit, offset, false)
		return err
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}
func (r *RecordRepository) Delete(ctx context.Context, p iam.Principal, object, id string, version int64) error {
	if !records.ValidID(id) || version < 1 {
		return records.ErrInvalid
	}
	return r.runMutation(ctx, p, object, func(t *recordTx) error {
		if err := t.allow(object, "delete"); err != nil {
			return err
		}
		if object == "Role" && id == metadata.GeneralRoleID {
			return records.ErrForbidden
		}
		ref := records.Ref{Object: object, ID: id}
		if err := t.checkAccess(ref, "delete", nil); err != nil {
			return err
		}
		if err := t.checkVersion(ref, version); err != nil {
			return err
		}
		// Only active incident records with an exposed logical endpoint see
		// their membership change. Preserve their optimistic concurrency fence.
		incident := map[records.Ref]bool{}
		touched := map[endpoint]bool{}
		for object, o := range t.defs.Objects {
			for key, rel := range o.Relations {
				if !slices.Contains(rel.Targets, ref.Object) {
					continue
				}
				binding, _ := t.cat.RelationBinding(object, key)
				binding.Reversed = !binding.Reversed
				others, err := t.boundMembers(ref, binding)
				if err != nil {
					return err
				}
				for _, other := range others {
					if other != ref {
						incident[other] = true
						touched[endpoint{other, key}] = true
					}
				}
			}
		}
		affected := t.newGraph(ref)
		affected.changed = incident
		before, err := affected.captureRules()
		if err != nil {
			return err
		}
		if _, err := t.Exec(ctx, "UPDATE "+lifecycle+" SET version=version+1, deleted_at=transaction_timestamp() WHERE id=$1", id); err != nil {
			return err
		}
		for ep := range touched {
			if err := t.requireRelation(ep); err != nil {
				// Deleting this row does not grant discovery of incident rows or their fields.
				if errors.Is(err, records.ErrInvalid) {
					return records.ErrInvalid
				}
				return err
			}
		}
		for other := range incident {
			if err := t.bump(other); err != nil {
				return err
			}
		}
		if err := t.refreshComputations(incident); err != nil {
			return err
		}
		if len(before) > 0 {
			if err := t.ruleInputs(nil).validateRules(before, nil); err != nil {
				if errors.Is(err, records.ErrInvalid) {
					return records.ErrInvalid
				}
				return err
			}
		}
		if err := bumpRecordACLRevision(t.ctx, t.Tx); err != nil {
			return err
		}
		return t.audit(ref)
	})
}
func (t *recordTx) checkVersion(ref records.Ref, expected int64) error {
	got, err := t.recordVersion(ref, true)
	if err != nil {
		return err
	}
	if got != expected {
		return records.ErrVersionConflict
	}
	return nil
}

func (t *recordTx) recordVersion(ref records.Ref, lock bool) (int64, error) {
	stmt := "SELECT l.version FROM " + lifecycle + " l JOIN " + objectTable(ref.Object) + " o USING(id) WHERE o.id=$1 AND l.deleted_at IS NULL"
	if lock {
		stmt += " FOR UPDATE OF l"
	}
	var version int64
	err := t.QueryRow(t.ctx, stmt, ref.ID).Scan(&version)
	return version, err
}
func (t *recordTx) audit(ref records.Ref) error {
	_, err := t.Exec(t.ctx, "UPDATE "+objectTable(ref.Object)+" SET "+attr("updatedAt")+"=transaction_timestamp(),"+attr("updatedById")+"=$2 WHERE id=$1", ref.ID, t.actor.SubjectID)
	return err
}

func sortedKeys[V any](m map[string]V) []string { return slices.Sorted(maps.Keys(m)) }
