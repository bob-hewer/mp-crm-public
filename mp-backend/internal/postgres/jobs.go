package postgres

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
	"mpcrm/internal/core/records/identity"
	"mpcrm/internal/utils/jsonutil"
)

const jobNamespace = "mpcrm_jobs"

// Internal producers may reuse a key after an incident closes. A browser
// retry can arrive after completion, so manual bulk keys live with the run.
const jobKeyPredicate = `dedup_key<>'' AND (retain_key OR state IN ('queued','running'))`
const jobKeyIndex = `CREATE UNIQUE INDEX jobs_dedup ON mpcrm_jobs.jobs(group_id,kind,subject_id,dedup_key) WHERE ` + jobKeyPredicate + `;`

// Historical terminal submissions may have reused a key. Old imports already
// discarded their digests. Only active keys can be carried across the upgrade.
const jobKeyUpgrade = `ALTER TABLE mpcrm_jobs.jobs ADD COLUMN retain_key boolean NOT NULL DEFAULT false;
 UPDATE mpcrm_jobs.jobs SET retain_key=true WHERE group_id='` + bulk.Group + `'
 AND kind IN ('` + bulk.ImportKind + `','` + bulk.ExportKind + `') AND subject_id<>'' AND schedule_id IS NULL
 AND dedup_key<>'' AND state IN ('queued','running');
 DROP INDEX mpcrm_jobs.jobs_active_dedup;` + jobKeyIndex

const requiredJobGroups = `('workflows'),('webhooks'),('mail'),('bulk'),('storage')`

const jobSchema = `CREATE SCHEMA mpcrm_jobs;
 CREATE TABLE mpcrm_jobs.groups(id text PRIMARY KEY,enabled boolean NOT NULL DEFAULT true,
 cron text NOT NULL DEFAULT '',timezone text NOT NULL DEFAULT 'UTC',next_run timestamptz,cutoff timestamptz,last_claim timestamptz);
 CREATE TABLE mpcrm_jobs.queues(id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),group_id text NOT NULL REFERENCES mpcrm_jobs.groups, created_at timestamptz NOT NULL DEFAULT clock_timestamp());
 CREATE INDEX queues_by_group ON mpcrm_jobs.queues(group_id);
 CREATE TABLE mpcrm_jobs.jobs(id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),group_id text NOT NULL REFERENCES mpcrm_jobs.groups,kind text NOT NULL,
 subject_id text NOT NULL,dedup_key text NOT NULL,retain_key boolean NOT NULL DEFAULT false,payload json NOT NULL CHECK(octet_length(payload::text)<=1048576),payload_digest bytea,
 checkpoint json CHECK(octet_length(checkpoint::text)<=1048576),processed bigint NOT NULL DEFAULT 0 CHECK(processed>=0),
 state text NOT NULL DEFAULT 'queued' CONSTRAINT job_lifecycle CHECK(state IN ('queued','running','succeeded','failed','canceled')),queue_id uuid REFERENCES mpcrm_jobs.queues,
 token text,lease_until timestamptz,attempts integer NOT NULL DEFAULT 0,admitted boolean NOT NULL DEFAULT false,
 last_error text NOT NULL DEFAULT '',last_failure_at timestamptz,
 requested_start timestamptz,due timestamptz NOT NULL DEFAULT clock_timestamp(),created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK((state='running')=(token IS NOT NULL)),CHECK((state='running')=(lease_until IS NOT NULL)),CHECK(state<>'running' OR queue_id IS NOT NULL));
 ` + jobKeyIndex + `
 CREATE UNIQUE INDEX jobs_active_lane ON mpcrm_jobs.jobs(queue_id) WHERE state='running';
 CREATE INDEX jobs_due ON mpcrm_jobs.jobs(group_id,kind,due,id) WHERE state='queued';
 CREATE INDEX jobs_expired ON mpcrm_jobs.jobs(group_id,lease_until) WHERE state='running';
 CREATE INDEX jobs_history ON mpcrm_jobs.jobs(created_at DESC,id DESC);
 CREATE TABLE mpcrm_jobs.results(job_id uuid NOT NULL REFERENCES mpcrm_jobs.jobs,page bigint NOT NULL,data json NOT NULL CHECK(octet_length(data::text)<=1048576),PRIMARY KEY(job_id,page));
 CREATE TABLE mpcrm_jobs.import_pages(job_id uuid NOT NULL REFERENCES mpcrm_jobs.jobs ON DELETE CASCADE,
 ordinal integer NOT NULL CHECK(ordinal>=0),data json NOT NULL CHECK(octet_length(data::text)<=1048576),PRIMARY KEY(job_id,ordinal));
 CREATE TABLE mpcrm_jobs.schedules(id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),group_id text NOT NULL REFERENCES mpcrm_jobs.groups,kind text NOT NULL,subject_id text NOT NULL,
 cron text NOT NULL,timezone text NOT NULL,enabled boolean NOT NULL,payload json NOT NULL CHECK(octet_length(payload::text)<=1048576),next_run timestamptz);
 CREATE INDEX scheduled_runs_due ON mpcrm_jobs.schedules(next_run,id) WHERE enabled;
 INSERT INTO mpcrm_jobs.groups(id) VALUES` + requiredJobGroups + `;
 INSERT INTO mpcrm_jobs.queues(group_id) SELECT id FROM mpcrm_jobs.groups UNION ALL SELECT 'workflows';`

// Keep the originating schedule ID with its run even after the schedule is deleted.
// Earlier installations cannot reconstruct provenance from an owner, kind and time.
const jobHistorySchema = `ALTER TABLE mpcrm_jobs.jobs ADD COLUMN schedule_id uuid;
 CREATE INDEX jobs_owner_history ON mpcrm_jobs.jobs(subject_id,created_at DESC,id DESC) WHERE group_id='bulk';
 CREATE INDEX jobs_schedule_history ON mpcrm_jobs.jobs(subject_id,schedule_id,created_at DESC,id DESC) WHERE schedule_id IS NOT NULL;`

const jobFailureSchema = `ALTER TABLE mpcrm_jobs.jobs ADD COLUMN row_failure json CHECK(octet_length(row_failure::text)<=8192);`

// Existing webhook queues keep their IDs and release policy. One lane
// per recipient lets a second address progress during a slow request.
const jobSerialSchema = `ALTER TABLE mpcrm_jobs.jobs ADD COLUMN serial_key text;
 UPDATE mpcrm_jobs.jobs SET serial_key=(payload->>'ruleId')||':primary'
 WHERE group_id='webhooks' AND kind='outgoing_webhook';
 CREATE INDEX jobs_serial_running ON mpcrm_jobs.jobs(group_id,serial_key) WHERE state='running' AND serial_key IS NOT NULL;
 CREATE INDEX jobs_serial_history ON mpcrm_jobs.jobs(group_id,serial_key,created_at DESC,id DESC) WHERE serial_key IS NOT NULL;
 INSERT INTO mpcrm_jobs.queues(group_id) SELECT 'webhooks'
 WHERE (SELECT count(*) FROM mpcrm_jobs.queues WHERE group_id='webhooks')=1;`

const jobContinuationIndex = `CREATE INDEX jobs_serial_waiting ON mpcrm_jobs.jobs(group_id,serial_key)
 WHERE state='queued' AND serial_key IS NOT NULL AND checkpoint IS NOT NULL;`

const maxRowFailureJSON = 8 << 10

type JobRepository struct {
	db           pgConnection
	catalog      catalogSnapshot
	readOnly     bool
	adminSubject string
}

var _ jobs.Store = (*JobRepository)(nil)
var _ jobs.Administration = (*JobRepository)(nil)

// ErrServiceMigrationRequired distinguishes an uninstalled or supported older
// service schema from lost data, invalid settings and connection failures.
var ErrServiceMigrationRequired = errors.New("service migration required")

// OpenJobs installs or upgrades the queue schema during explicit migration.
func (s *Service) OpenJobs(ctx context.Context) (*JobRepository, error) {
	return s.openJobs(ctx, true)
}

// LoadJobs checks the schema and required schedules without changing them.
// The returned repository supports normal job operations after the check.
func (s *Service) LoadJobs(ctx context.Context) (*JobRepository, error) {
	return s.openJobs(ctx, false)
}

func (s *Service) openJobs(ctx context.Context, migrate bool) (*JobRepository, error) {
	r := &JobRepository{db: s.sessionPool}
	var opts pgx.TxOptions
	if !migrate {
		opts.AccessMode = pgx.ReadOnly
	}
	err := pgx.BeginTxFunc(ctx, s.sessionPool, opts, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SET LOCAL search_path=pg_catalog; SELECT pg_advisory_xact_lock(hashtextextended('mpcrm_jobs.schema',0))`); err != nil {
			return err
		}
		var installed bool
		if err := tx.QueryRow(ctx, `SELECT to_regnamespace('mpcrm_jobs') IS NOT NULL`).Scan(&installed); err != nil {
			return err
		}
		if installed {
			if err := checkJobSchema(ctx, tx, migrate); err != nil {
				return err
			}
			if !migrate {
				return checkSystemSchedules(ctx, tx)
			}
			return upgradeQueuedRepeats(ctx, tx)
		}
		if !migrate {
			return ErrServiceMigrationRequired
		}
		if _, err := tx.Exec(ctx, jobSchema+jobHistorySchema+jobFailureSchema+jobSerialSchema+jobContinuationIndex); err != nil {
			return err
		}
		var now time.Time
		if err := tx.QueryRow(ctx, `SELECT clock_timestamp()`).Scan(&now); err != nil {
			return err
		}
		next, err := jobs.Next("*/5 * * * *", "UTC", now)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE mpcrm_jobs.groups SET cron='*/5 * * * *',next_run=$1 WHERE id='mail'`, next)
		return err
	})
	if err != nil {
		return nil, err
	}
	return r, nil
}

func checkJobSchema(ctx context.Context, tx pgx.Tx, migrate bool) error {
	// Refuse to reseed a partial existing schema. Check the tables shared
	// by all supported versions before considering any upgrades.
	if _, err := tx.Exec(ctx, `SELECT g.id,q.id,j.id,j.payload_digest,j.requested_start,s.id,r.page,i.ordinal
 FROM mpcrm_jobs.groups g,mpcrm_jobs.queues q,mpcrm_jobs.jobs j,mpcrm_jobs.schedules s,mpcrm_jobs.results r,mpcrm_jobs.import_pages i LIMIT 0`); err != nil {
		return err
	}
	var missingQueue, lifecycle, legacyLifecycle, history, rowFailure, retainedKeys, dedup, legacyDedup, serialKeys, twoWebhookQueues, continuations bool
	if err := tx.QueryRow(ctx, `SELECT
 EXISTS(SELECT FROM (VALUES`+requiredJobGroups+`) AS expected(id)
    WHERE NOT EXISTS (SELECT FROM mpcrm_jobs.groups g JOIN mpcrm_jobs.queues q ON q.group_id=g.id WHERE g.id=expected.id)),
 EXISTS(SELECT FROM pg_constraint WHERE conrelid='mpcrm_jobs.jobs'::regclass AND conname='job_lifecycle'),
 EXISTS(SELECT FROM pg_constraint WHERE conrelid='mpcrm_jobs.jobs'::regclass AND conname='jobs_state_check'),
 bool_or(attname='schedule_id'),bool_or(attname='row_failure'),bool_or(attname='retain_key'),
 to_regclass('mpcrm_jobs.jobs_dedup') IS NOT NULL, to_regclass('mpcrm_jobs.jobs_active_dedup') IS NOT NULL,
 bool_or(attname='serial_key'), (SELECT count(*)>=2 FROM mpcrm_jobs.queues WHERE group_id='webhooks'),
 to_regclass('mpcrm_jobs.jobs_serial_waiting') IS NOT NULL
 FROM pg_attribute WHERE attrelid='mpcrm_jobs.jobs'::regclass AND NOT attisdropped`).Scan(
		&missingQueue, &lifecycle, &legacyLifecycle, &history, &rowFailure, &retainedKeys, &dedup, &legacyDedup, &serialKeys, &twoWebhookQueues, &continuations); err != nil {
		return err
	}
	// A previous installation had the generated state constraint name and
	// an active-only key index. Losing either is not a supported upgrade.
	if missingQueue || serialKeys && !twoWebhookQueues || (!lifecycle && !legacyLifecycle) || (retainedKeys && !dedup) || (!retainedKeys && !legacyDedup) {
		return errors.New("incomplete job database")
	}
	for _, step := range []struct {
		present bool
		ddl     string
	}{
		{lifecycle, `ALTER TABLE mpcrm_jobs.jobs DROP CONSTRAINT jobs_state_check, ADD CONSTRAINT job_lifecycle CHECK(state IN ('queued','running','succeeded','failed','canceled'))`},
		{history, jobHistorySchema},
		{rowFailure, jobFailureSchema},
		{retainedKeys, jobKeyUpgrade},
		{serialKeys, jobSerialSchema},
		{continuations, jobContinuationIndex},
	} {
		if step.present {
			continue
		}
		if !migrate {
			return ErrServiceMigrationRequired
		}
		if _, err := tx.Exec(ctx, step.ddl); err != nil {
			return err
		}
	}
	return nil
}

func (r *JobRepository) WithCatalog(snapshot catalogSnapshot) *JobRepository {
	out := *r
	out.catalog = snapshot
	return &out
}
func (r *JobRepository) WithSettingsAccess(ctx context.Context, p access.Principal, action string, fn func(jobs.Administration) error) error {
	if fn == nil {
		return jobs.ErrInvalid
	}
	if action != "read" && action != "update" {
		return access.ErrForbidden
	}
	return pgx.BeginFunc(ctx, r.db, func(tx pgx.Tx) error {
		if err := requireSettings(ctx, tx, r.catalog, p, "jobs", action, access.ErrForbidden); err != nil {
			return err
		}
		scoped := *r
		scoped.db = tx
		scoped.readOnly = action == "read"
		scoped.adminSubject = p.SubjectID
		return fn(&scoped)
	})
}
func jobError(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return jobs.ErrNotFound
	}
	var pe *pgconn.PgError
	if errors.As(err, &pe) {
		switch pe.Code {
		case "23503":
			return jobs.ErrNotFound
		case "23505":
			return jobs.ErrConflict
		case "22P02", "22003", "22021", "22P05", "23514":
			return jobs.ErrInvalid
		}
	}
	return err
}
func jobField(s string, max int, empty bool) bool {
	return len(s) <= max && (empty || s != "") && strings.IndexByte(s, 0) < 0 && utf8.ValidString(s)
}

const maxJobJSON = 1 << 20

func validJobJSON(b json.RawMessage) bool {
	return len(b) <= maxJobJSON && (len(b) == 0 || json.Valid(b))
}

// Keep the submitted representation for readers. Hash a strict, stable encoding
// for keyed input. Object order and whitespace are immaterial,
// while numbers retain their exact spelling and are never expanded.
func jobInput(raw json.RawMessage, deduplicate bool) (json.RawMessage, []byte, error) {
	if len(raw) == 0 {
		raw = json.RawMessage(`{}`)
	}
	if len(raw) > maxJobJSON {
		return nil, nil, jobs.ErrInvalid
	}
	value, err := jsonutil.ParseValue(raw)
	if err != nil {
		return nil, nil, jobs.ErrInvalid
	}
	if !deduplicate {
		return raw, nil, nil
	}
	canonical, err := json.Marshal(value)
	if err != nil {
		return nil, nil, jobs.ErrInvalid
	}
	h := sha256.Sum256(canonical)
	return raw, h[:], nil
}

const expiredJob = `state='running' AND lease_until<=statement_timestamp()`
const visibleJobState = `CASE WHEN ` + expiredJob + ` THEN 'queued' ELSE state END`
const jobBaseFields = `id::text,group_id,kind,subject_id,CASE WHEN ` + expiredJob + ` THEN '' ELSE coalesce(queue_id::text,'') END,` + visibleJobState + `,attempts,processed,created_at,last_error,last_failure_at,coalesce(schedule_id::text,'')`

func jobFields(j *jobs.Job) []any {
	return []any{&j.ID, &j.Group, &j.Kind, &j.SubjectID, &j.QueueID, &j.State, &j.Attempts, &j.Processed, &j.CreatedAt, &j.LastError, &j.LastFailureAt, &j.ScheduleID}
}
func readJob(row pgx.Row) (jobs.Job, error) {
	var j jobs.Job
	err := row.Scan(jobFields(&j)...)
	return j, jobError(err)
}

func readOwnedJob(row pgx.Row) (jobs.Job, error) {
	var j jobs.Job
	err := row.Scan(append(jobFields(&j), &j.RowFailure)...)
	return j, jobError(err)
}

// PostgreSQL timestamps have microsecond precision. A zero value means that
// the producer did not request a specific time, including for deduplication.
func requestedStart(when time.Time) *time.Time {
	if when.IsZero() {
		return nil
	}
	u := when.UTC().Truncate(time.Microsecond)
	return &u
}

func (r *JobRepository) Enqueue(ctx context.Context, req jobs.Request) (jobs.Job, error) {
	var j jobs.Job
	err := pgx.BeginFunc(ctx, r.db, func(tx pgx.Tx) error { var err error; j, err = EnqueueJobTx(ctx, tx, req); return err })
	return j, err
}

// EnqueueJobTx joins the producer's transaction. A single unique index
// arbitrates concurrent claims of a key even as the worker finishes a run.
// A matching retry returns current progress without restoring discarded input.
func EnqueueJobTx(ctx context.Context, tx pgx.Tx, req jobs.Request) (jobs.Job, error) {
	if !jobField(req.Group, 64, false) || !jobField(req.Kind, 128, false) || !jobField(req.SubjectID, 128, true) || !jobField(req.DedupKey, 512, true) {
		return jobs.Job{}, jobs.ErrInvalid
	}
	payload, digest, err := jobInput(req.Payload, req.DedupKey != "")
	if err != nil {
		return jobs.Job{}, err
	}
	retainKey := req.DedupKey != "" && req.SubjectID != "" && req.Group == bulk.Group && (req.Kind == bulk.ImportKind || req.Kind == bulk.ExportKind)
	var j jobs.Job
	err = tx.QueryRow(ctx, `INSERT INTO mpcrm_jobs.jobs AS existing(
 group_id,kind,subject_id,dedup_key,payload,requested_start,due,payload_digest,retain_key)
 VALUES($1,$2,$3,$4,$5,$6,greatest(clock_timestamp(),$6::timestamptz),$7,$8)
 ON CONFLICT(group_id,kind,subject_id,dedup_key) WHERE `+jobKeyPredicate+`
 DO UPDATE SET dedup_key=existing.dedup_key
 WHERE existing.payload_digest=excluded.payload_digest AND existing.requested_start IS NOT DISTINCT FROM excluded.requested_start
 RETURNING `+jobBaseFields+`,row_failure`, req.Group, req.Kind, req.SubjectID, req.DedupKey, payload, requestedStart(req.NotBefore), digest, retainKey).Scan(append(jobFields(&j), &j.RowFailure)...)
	if errors.Is(err, pgx.ErrNoRows) {
		return jobs.Job{}, jobs.ErrConflict
	}
	return j, jobError(err)
}
func (r *JobRepository) GetJob(ctx context.Context, id string) (jobs.Job, error) {
	if !identity.Valid(id) {
		return jobs.Job{}, jobs.ErrNotFound
	}
	return readJob(r.db.QueryRow(ctx, `SELECT `+jobBaseFields+` FROM mpcrm_jobs.jobs WHERE id=$1`, id))
}
func (r *JobRepository) GetOwnedJob(ctx context.Context, id, owner string) (jobs.Job, error) {
	if owner == "" || !identity.Valid(id) {
		return jobs.Job{}, jobs.ErrNotFound
	}
	return readOwnedJob(r.db.QueryRow(ctx, `SELECT `+jobBaseFields+`,row_failure FROM mpcrm_jobs.jobs WHERE id=$1 AND subject_id=$2`, id, owner))
}

// ListOwnedBulkJobs covers the owner's manual and scheduled runs. No private input
// or checkpoint is loaded for monitoring, including for large streamed imports.
func (r *JobRepository) ListOwnedBulkJobs(ctx context.Context, owner, scheduleID string, limit, offset int) ([]jobs.Job, error) {
	if owner == "" || (scheduleID != "" && !identity.Valid(scheduleID)) || limit < 1 || limit > 100 || offset < 0 || offset > 1_000_000 {
		return nil, jobs.ErrInvalid
	}
	query := `SELECT ` + jobBaseFields + `,row_failure FROM mpcrm_jobs.jobs WHERE subject_id=$1 AND group_id='bulk' AND kind IN ($2,$3)`
	args := []any{owner, bulk.ImportKind, bulk.ExportKind, limit, offset}
	if scheduleID != "" {
		query += " AND schedule_id=$6"
		args = append(args, scheduleID)
	}
	rows, err := r.db.Query(ctx, query+" ORDER BY created_at DESC,id DESC LIMIT $4 OFFSET $5", args...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (jobs.Job, error) { return readOwnedJob(row) })
}
func (r *JobRepository) JobResult(ctx context.Context, id, owner string, after int64, limit int) ([]jobs.ResultPage, error) {
	if after < 0 || limit < 0 || limit > 100 {
		return nil, jobs.ErrInvalid
	}
	if limit == 0 {
		limit = 1
	}
	j, err := r.GetOwnedJob(ctx, id, owner)
	if err != nil {
		return nil, err
	}
	if j.State != "succeeded" {
		return nil, jobs.ErrConflict
	}
	rows, err := r.db.Query(ctx, `SELECT page,data FROM mpcrm_jobs.results WHERE job_id=$1 AND page>$2 ORDER BY page LIMIT $3`, id, after, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[jobs.ResultPage])
}
