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
	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/pipelines"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
	"mpcrm/internal/core/workflows"
	"mpcrm/internal/iam"
	"mpcrm/internal/migrations"
)

const lifecycle = recordNamespace + ".lifecycle"

// Keep technical record state outside the metadata-owned model. Adding this
// store can upgrade the previous release without changing the catalog digest.
func reconcileRecordStore(ctx context.Context, tx pgx.Tx) error {
	return checkRecordStore(ctx, tx, true)
}

func checkRecordStore(ctx context.Context, tx pgx.Tx, migrate bool) error {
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
	if migrate {
		// Bound age-ordered retention scans by the number of tombstones.
		if _, err := tx.Exec(ctx, "CREATE INDEX IF NOT EXISTS lifecycle_expired ON "+lifecycle+" (deleted_at,id) WHERE deleted_at IS NOT NULL"); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "ALTER TABLE "+lifecycle+" ADD COLUMN IF NOT EXISTS cascade_id uuid, ADD COLUMN IF NOT EXISTS cascade_parent uuid; CREATE INDEX IF NOT EXISTS lifecycle_parent ON "+lifecycle+"(cascade_parent,cascade_id) WHERE cascade_parent IS NOT NULL"); err != nil {
			return err
		}
	}
	if err := checkRecordReplays(ctx, tx, migrate); err != nil {
		return err
	}
	if err := reconcileRecordMerges(ctx, tx); err != nil {
		return err
	}
	if err := reconcileTransferHistory(ctx, tx); err != nil {
		return err
	}
	if err := reconcileUpsertConflicts(ctx, tx); err != nil {
		return err
	}
	if err := reconcileLayouts(ctx, tx); err != nil {
		return err
	}
	if err := reconcileTagCatalog(ctx, tx); err != nil {
		return err
	}
	if err := reconcileViews(ctx, tx); err != nil {
		return err
	}
	if err := reconcileSelections(ctx, tx); err != nil {
		return err
	}
	if err := checkWorkflows(ctx, tx, migrate); err != nil {
		return err
	}
	if err := reconcilePipelineStore(ctx, tx, migrate); err != nil {
		return err
	}
	if err := reconcileHistory(ctx, tx); err != nil {
		return err
	}
	if err := reconcileCollaboration(ctx, tx, migrate); err != nil {
		return err
	}
	if err := reconcileTaskColumnRules(ctx, tx); err != nil {
		return err
	}
	if err := reconcileTasks(ctx, tx); err != nil {
		return err
	}
	if migrate {
		if err := reconcileExpressionSQL(ctx, tx); err != nil {
			return err
		}
	}
	if err := reconcileUploads(ctx, tx); err != nil {
		return err
	}
	if err := reconcilePlacement(ctx, tx); err != nil {
		return err
	}
	if err := reconcileRecordFolders(ctx, tx); err != nil {
		return err
	}
	if err := checkHTTPQuotas(ctx, tx, migrate); err != nil {
		return err
	}
	if err := checkOutgoingRules(ctx, tx, migrate); err != nil {
		return err
	}
	if err := checkOutgoingActions(ctx, tx, migrate); err != nil {
		return err
	}
	if err := checkWebhookAlerts(ctx, tx, migrate); err != nil {
		return err
	}
	if err := reconcileWebhooks(ctx, tx); err != nil {
		return err
	}
	if err := reconcilePush(ctx, tx); err != nil {
		return err
	}
	return reconcileRolePublication(ctx, tx)
}

type RecordRepository struct {
	system           *Service
	httpClock        func(*recordTx) (time.Time, error)
	outgoing         *integrations.Outbound
	workflowHTTP     workflows.Transport
	workflowRequests integrations.WorkflowRequests
	workflowWake     func()
	draftExpiry      func(context.Context, string, records.Ref) (time.Time, error)
	publishRoles     func(context.Context) error
	rules            records.GraphRules
	transaction      *recordTx
	pool             *pgxpool.Pool
	snapshot         func() *metadata.Catalog
	models           *atomic.Pointer[recordModel]
}
type recordModel struct {
	kanban        records.KanbanCapabilities
	workflow      *recordModel
	editorFields  map[string]map[string][]metadata.Attribute
	editorRules   map[string]map[string]expressions.FieldRules
	pipelines     map[string]*pipelines.Model
	generators    map[string][]fieldGenerator
	duplicateKeys map[string][]schema.CompositeKey
	uniqueFields  map[string]map[string]schema.CompositeKey
	compositeKeys map[string][]schema.CompositeKey
	columns       expressions.ColumnPlan
	dynamic       expressions.RulePlan
	ruleError     error
	calculations  []calculationStep
	previewFields map[string][]string
	defaults      map[string][]records.FieldDefault
	defaultError  error
	cat           *metadata.Catalog
	defs          metadata.Definitions
	projector     *records.Projector
	decoder       *records.CommandDecoder
	retries       map[string]*atomic.Int64
}

// ConfigureKanban runs before loading the publication. A checked restart
// builds a new service, keeping in-flight transactions on their own model.
func (s *Service) ConfigureKanban(policy records.KanbanCapabilities) {
	s.kanban = &policy
}

func (s *Service) buildRecordModel(c *metadata.Catalog) *recordModel {
	if s.kanban == nil {
		return newRecordModel(c)
	}
	return recordModelFor(c, *s.kanban)
}

func newRecordModel(c *metadata.Catalog) *recordModel {
	return recordModelFor(c, records.DefaultKanban())
}

func recordModelFor(c *metadata.Catalog, policy records.KanbanCapabilities) *recordModel {
	keys := make(map[string][]schema.CompositeKey)
	fields := map[string]map[string]schema.CompositeKey{}
	hints := map[string][]schema.CompositeKey{}
	defs := c.Definitions()
	retries := make(map[string]*atomic.Int64)
	for object := range c.RecordObjects() {
		retries[object] = new(atomic.Int64)
		for _, idx := range c.Indexes(object).Fields {
			name := idx.Field
			if idx.Dedup {
				hints[object] = append(hints[object], schema.ComparisonKey(c, object, []string{name}))
			}
			if !idx.Unique {
				continue
			}
			key, ok := schema.UniqueFieldKey(c, object, name)
			if !ok {
				continue
			}
			if fields[object] == nil {
				fields[object] = map[string]schema.CompositeKey{}
			}
			fields[object][name] = key
		}
		if groups := schema.CompositeKeys(c, object); len(groups) > 0 {
			keys[object] = groups
		}
	}
	plan, err := expressions.CompileRules(c)
	columns, columnErr := expressions.CompileColumns(c, defs, policy)
	if err == nil {
		err = columnErr
	}
	defaults, defaultErr := records.CompileDefaults(c)
	models, pipelineErr := pipelines.CompileFor(c, defs, policy)
	if err == nil {
		err = pipelineErr
	}
	for object, m := range models {
		if defaultErr == nil && defs.Objects[object].Fields[m.Field].Settings["defaultValue"] == nil {
			defaults[object] = append(defaults[object], records.FieldDefault{Field: m.Field, Columns: map[string]any{m.Field: m.Start}})
		}
	}
	// Index schema fragments once per publication. A small editor request
	// should never walk every field of a wide object.
	attrs := map[string]map[string][]metadata.Attribute{}
	rules := map[string]map[string]expressions.FieldRules{}
	for object := range c.RecordObjects() {
		attrs[object] = map[string][]metadata.Attribute{}
		for _, a := range c.Attributes(object) {
			attrs[object][a.Field] = append(attrs[object][a.Field], a)
		}
		rules[object] = map[string]expressions.FieldRules{}
		for _, rule := range plan[object] {
			rules[object][rule.Field] = rule
		}
	}
	model := &recordModel{kanban: policy, columns: columns, editorFields: attrs, editorRules: rules, dynamic: plan, ruleError: err, pipelines: models,
		cat: c, defs: defs, duplicateKeys: hints, uniqueFields: fields, retries: retries, compositeKeys: keys, calculations: calculationPlan(c),
		previewFields: draftFields(c),
		generators:    generatorPlan(c),
		defaults:      defaults,
		defaultError:  defaultErr,
		projector:     records.NewProjector(c),
		decoder:       records.NewCommandDecoder(c),
	}
	model.prepareWorkflowFields()
	return model
}

// PrepareRecordModel runs under the catalog publisher's activation lock,
// including when a committed catalog is recovered after a lost commit reply.
func (s *Service) PrepareRecordModel(c *metadata.Catalog) {
	if model := s.recordModel.Load(); model == nil || model.cat.Digest() != c.Digest() {
		s.recordModel.Store(s.buildRecordModel(c))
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
			s.recordModel.CompareAndSwap(nil, s.buildRecordModel(c))
		}
	}
	return &RecordRepository{system: s, httpClock: databaseTime, pool: s.sessionPool, snapshot: snapshot, models: &s.recordModel}
}

// WithRolePublication binds the installation's publisher. Without it a Role
// creation fails in the record transaction, before it can create an identity.
func (r *RecordRepository) WithRolePublication(publish func(context.Context) error) *RecordRepository {
	next := *r
	next.publishRoles = publish
	return &next
}

func (t *recordTx) environment() expressions.Environment {
	return expressions.Environment{Actor: t.actor.SubjectID, Now: t.evaluationTime}
}

type recordTx struct {
	tags                 *records.TagCatalog
	mirroringTask        bool
	reservationWrites    map[string]bool
	viewCalculations     map[calculationKey]bool
	workflowDepth        int
	workflowCause        string
	workflowWake         func()
	suppressWorkflows    bool
	evaluationTime       time.Time
	draftExpiry          func(context.Context, string, records.Ref) (time.Time, error)
	history              map[string]*pendingChange
	mergeRestoreObject   string
	retriedUpsert        bool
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
	_, err := r.runOnce(ctx, p, false, op)
	return recordError(err)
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
		_, err := r.runOnce(ctx, p, preferIndexes, op)
		return err
	})
	return recordError(err)
}

func retryRecordTransaction(ctx context.Context, retries *atomic.Int64, run func(bool) error) error {
	var signaled, retriedUpsert bool
	for attempt := 1; ; attempt++ {
		err := run(retries != nil && retries.Load() > 0)
		// Re-run the entire decision and any receipt reservation. A second
		// miss against a claimed key can be a hidden row. Keep it opaque.
		if errors.Is(err, errUpsertRace) {
			if retriedUpsert || attempt == maxRecordAttempts {
				return records.ErrConflict
			}
			retriedUpsert = true
			continue
		}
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

func (r *RecordRepository) runOnce(ctx context.Context, p iam.Principal, preferIndexes bool, op func(*recordTx) error) (commitAttempted bool, err error) {
	var t *recordTx
	err = pgx.BeginTxFunc(ctx, r.pool, pgx.TxOptions{IsoLevel: pgx.Serializable}, func(tx pgx.Tx) error {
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
		t = newRecordTx(ctx, tx, model, p, r.rules)
		t.workflowWake = r.workflowWake
		t.rolePublisher = r.publishRoles != nil
		t.draftExpiry = r.draftExpiry
		if err := op(t); err != nil {
			return err
		}
		if err := t.flushHistory(); err != nil {
			return err
		}
		// pgx attempts COMMIT only when this entire callback succeeds.
		// A receipt alone cannot establish that the transaction got this far.
		commitAttempted = true
		return nil
	})
	if err == nil {
		for _, notify := range t.afterCommit {
			notify()
		}
		if t.pendingRoles && !t.deferRolePublication {
			if err := r.publishRoles(ctx); err != nil {
				return commitAttempted, &rolePublicationError{cause: err}
			}
		}
	}
	return commitAttempted, err
}

func recordError(err error) error {
	var cause *pgconn.PgError
	if errors.As(err, &cause) {
		switch cause.Code {
		case "22012":
			return expressions.ErrDivisionByZero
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
	return r.GetWithImages(ctx, p, object, id, records.ImageOptions{})
}

func (r *RecordRepository) GetWithImages(ctx context.Context, p iam.Principal, object, id string, images records.ImageOptions, relatedFields ...string) (records.Row, error) {
	var row records.Row
	err := r.run(ctx, p, func(t *recordTx) error {
		var err error
		ref := records.Ref{Object: object, ID: id}
		row, err = t.readWithImages(ref, true, images)
		if err != nil {
			return err
		}
		if r.transaction == nil && row.WorkflowTask != nil {
			if err := t.displayAssignments([]records.Row{row}); err != nil {
				return err
			}
		}
		if object == "Booking" && p.KeyID == "" {
			row.BookingActions, err = t.bookingActions(id)
			if err != nil {
				return err
			}
		}
		if object == "TaskStage" && p.KeyID == "" && t.decisions[object].Admin && t.kanban.AnyEnabled() {
			rules, err := t.readTaskColumnRules([]string{id}, []string{id})
			if err != nil {
				return err
			}
			value := rules[id]
			row.ColumnRules = &value
		}
		if err := t.externalServiceValues(object, row); err != nil {
			return err
		}
		if len(relatedFields) == 0 {
			return t.exposeTagNames(object, row)
		}
		plan, err := t.displayPlan(object, relatedFields)
		if err != nil {
			return err
		}
		rows := []records.Row{row}
		if err := plan.project(t, object, rows); err != nil {
			return err
		}
		row = rows[0]
		return t.exposeTagNames(object, row)
	})
	if err != nil {
		return records.Row{}, err
	}
	return row, nil
}
func (r *RecordRepository) List(ctx context.Context, p iam.Principal, object string, options records.ListOptions) ([]records.Row, error) {
	if options.Limit < 1 || options.Limit > records.MaxRequestRecords || options.Offset < 0 {
		return nil, records.ErrInvalid
	}
	out := []records.Row{}
	err := r.run(ctx, p, func(t *recordTx) error {
		var err error
		out, err = t.projectSelection(object, nil, options, false, false)
		if err != nil {
			return err
		}
		if r.transaction == nil && object == "Task" {
			if err := t.displayAssignments(out); err != nil {
				return err
			}
		}
		return t.exposeTagNames(object, out...)
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}
func (r *RecordRepository) Delete(ctx context.Context, p iam.Principal, object, id string, version int64) error {
	return r.runMutation(ctx, p, object, func(t *recordTx) error {
		return t.changeTrash(object, "delete", map[string]int64{id: version})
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
func sortedKeys[V any](m map[string]V) []string { return slices.Sorted(maps.Keys(m)) }

func newRecordTx(ctx context.Context, tx pgx.Tx, model *recordModel, p iam.Principal, rules records.GraphRules) *recordTx {
	return &recordTx{evaluationTime: time.Now().UTC().Truncate(time.Microsecond), Tx: tx, ctx: ctx, recordModel: model, actor: p, rules: rules, permissions: make(map[[2]string]bool), decisions: make(map[string]metadata.RecordAccess)}
}
