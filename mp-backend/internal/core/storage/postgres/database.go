package storagepg

import (
	"context"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/metadata"
)

// Row and Rows are the cursor operations needed by the storage queries.
type Row interface{ Scan(...any) error }
type Rows interface {
	Row
	Next() bool
	Err() error
	Close()
}

// Database executes PostgreSQL statements on a pool or a single transaction.
// A nested Transaction is a savepoint. SettingsTransaction runs its callback
// only after checking the active catalog and grant inside that transaction.
type Database interface {
	EnqueueRepair(context.Context) (string, error)
	EnqueueMigratedRepairs(context.Context) error
	LockJob(context.Context, jobs.Job) error
	FinishRepair(context.Context, jobs.Job) error
	Transaction(context.Context, func(Database) error) error
	SettingsTransaction(context.Context, func() *metadata.Catalog, access.Principal, string, func(Database) error) error
	Exec(context.Context, string, ...any) (int64, error)
	Query(context.Context, string, ...any) (Rows, error)
	QueryRow(context.Context, string, ...any) Row
}

func collect[T any](rows Rows, read func(Row) (T, error)) ([]T, error) {
	defer rows.Close()
	out := make([]T, 0)
	for rows.Next() {
		v, err := read(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}
