package postgres

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/storage"
	storagepg "mpcrm/internal/core/storage/postgres"
)

// OpenFileStore supplies the shared PostgreSQL pool and settings authorizer.
func (s *Service) OpenFileStore(ctx context.Context, key []byte, rules storage.ConfigRules) (*storagepg.FileStore, error) {
	return storagepg.Open(ctx, storageDB{s.sessionPool}, key, rules)
}

// LoadFileStore checks the existing schema and key without installing tables,
// seeding destinations or transferring repair leases to the job queue.
func (s *Service) LoadFileStore(ctx context.Context, key []byte, rules storage.ConfigRules) (*storagepg.FileStore, error) {
	store, err := storagepg.Load(ctx, storageDB{s.sessionPool}, key, rules)
	if errors.Is(err, storagepg.ErrMigrationRequired) {
		return nil, ErrServiceMigrationRequired
	}
	return store, err
}

type storageTx struct {
	storageDB
	tx pgx.Tx
}

type storageDB struct{ conn pgConnection }

func pinUpload(ctx context.Context, tx pgx.Tx, f storage.File) error {
	return storagepg.PinUpload(ctx, storageTx{storageDB{tx}, tx}, f)
}

func (db storageDB) Exec(ctx context.Context, query string, args ...any) (int64, error) {
	tag, err := db.conn.Exec(ctx, query, args...)
	return tag.RowsAffected(), err
}
func (db storageDB) Query(ctx context.Context, query string, args ...any) (storagepg.Rows, error) {
	return db.conn.Query(ctx, query, args...)
}
func (db storageDB) QueryRow(ctx context.Context, query string, args ...any) storagepg.Row {
	return db.conn.QueryRow(ctx, query, args...)
}
func (db storageDB) Transaction(ctx context.Context, fn func(storagepg.Transaction) error) error {
	return pgx.BeginFunc(ctx, db.conn, func(tx pgx.Tx) error { return fn(storageTx{storageDB{tx}, tx}) })
}
func (db storageTx) RequireSettings(ctx context.Context, snapshot func() *metadata.Catalog, p access.Principal, action string) error {
	return requireSettings(ctx, db.tx, snapshot, p, "storage", action, access.ErrForbidden)
}

// Queue changes use the file transaction. Blob I/O takes place outside it.
func (db storageTx) EnqueueRepair(ctx context.Context) (string, error) {
	j, err := EnqueueJobTx(ctx, db.tx, jobs.Request{Group: "storage", Kind: storage.RepairKind})
	return j.ID, err
}

// EnqueueMigratedRepairs imports the complete legacy queue on the server.
// Storage supplies the source relation; the queue adapter owns the job schema.
func (db storageTx) EnqueueMigratedRepairs(ctx context.Context) error {
	_, err := db.tx.Exec(ctx, `INSERT INTO mpcrm_jobs.jobs(id,group_id,kind,subject_id,dedup_key,payload)
 SELECT job_id,'storage',$1,'','','{}'::json FROM (`+storagepg.MigratedRepairJobIDs+`) pending`, storage.RepairKind)
	return err
}

func (db storageTx) LockJob(ctx context.Context, j jobs.Job) error {
	return LockJobTx(ctx, db.tx, j)
}

// FinishRepair commits progress with the restored copy's metadata.
func (db storageTx) FinishRepair(ctx context.Context, j jobs.Job) error {
	return FinishJobTx(ctx, db.tx, j, jobs.Step{Done: true, Processed: 1})
}
