package postgres

import (
	"context"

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

type storageDB struct{ conn pgConnection }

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
func (db storageDB) Transaction(ctx context.Context, fn func(storagepg.Database) error) error {
	return pgx.BeginFunc(ctx, db.conn, func(tx pgx.Tx) error { return fn(storageDB{tx}) })
}
func (db storageDB) SettingsTransaction(ctx context.Context, snapshot func() *metadata.Catalog, p access.Principal, action string, fn func(storagepg.Database) error) error {
	return pgx.BeginFunc(ctx, db.conn, func(tx pgx.Tx) error {
		if err := requireSettings(ctx, tx, snapshot, p, "storage", action, access.ErrForbidden); err != nil {
			return err
		}
		return fn(storageDB{tx})
	})
}

// Queue changes use the file transaction. Blob I/O takes place outside it.
func (db storageDB) EnqueueRepair(ctx context.Context) (string, error) {
	tx, ok := db.conn.(pgx.Tx)
	if !ok {
		return "", jobs.ErrInvalid
	}
	j, err := EnqueueJobTx(ctx, tx, jobs.Request{Group: "storage", Kind: storage.RepairKind})
	return j.ID, err
}

// EnqueueMigratedRepairs imports the complete legacy queue on the server.
// Storage supplies the source relation; the queue adapter owns the job schema.
func (db storageDB) EnqueueMigratedRepairs(ctx context.Context) error {
	tx, ok := db.conn.(pgx.Tx)
	if !ok {
		return jobs.ErrInvalid
	}
	_, err := tx.Exec(ctx, `INSERT INTO mpcrm_jobs.jobs(id,group_id,kind,subject_id,dedup_key,payload)
 SELECT job_id,'storage',$1,'','','{}'::json FROM (`+storagepg.MigratedRepairJobIDs+`) pending`, storage.RepairKind)
	return err
}

func (db storageDB) LockJob(ctx context.Context, j jobs.Job) error {
	tx, ok := db.conn.(pgx.Tx)
	if !ok {
		return jobs.ErrInvalid
	}
	return LockJobTx(ctx, tx, j)
}

// FinishRepair commits progress with the restored copy's metadata.
func (db storageDB) FinishRepair(ctx context.Context, j jobs.Job) error {
	tx, ok := db.conn.(pgx.Tx)
	if !ok {
		return jobs.ErrInvalid
	}
	return FinishJobTx(ctx, tx, j, jobs.Step{Done: true, Processed: 1})
}
