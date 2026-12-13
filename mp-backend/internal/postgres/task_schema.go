package postgres

import (
	"context"

	"github.com/jackc/pgx/v5"
)

const (
	taskState    = recordNamespace + ".task_state"
	taskDigests  = recordNamespace + ".task_digests"
	taskContexts = recordNamespace + ".task_contexts"
)

// A task and its regular fields belong to the record catalog. The extra
// tables hold only personal state, context identities and scheduling fences.
func reconcileTasks(ctx context.Context, tx pgx.Tx) error {
	var installed bool
	if err := tx.QueryRow(ctx, "SELECT to_regclass($1) IS NOT NULL", taskState).Scan(&installed); err != nil || installed {
		return err
	}
	_, err := tx.Exec(ctx, `CREATE TABLE `+taskState+`(
 id uuid PRIMARY KEY REFERENCES `+accountIdentities+` ON DELETE CASCADE,
 assignee uuid, seen_at timestamptz, series uuid NOT NULL, ordinal bigint NOT NULL,
 generation bigint NOT NULL, anchor_at timestamptz,next_at timestamptz, reminder_at timestamptz,
 advanced boolean NOT NULL DEFAULT false, UNIQUE(series,ordinal));
 CREATE TABLE `+taskDigests+`(recipient uuid PRIMARY KEY REFERENCES `+accountUsers+` ON DELETE CASCADE,day date NOT NULL);
 CREATE TABLE `+taskContexts+`(
 task_id uuid NOT NULL REFERENCES `+accountIdentities+` ON DELETE CASCADE,
 context_id uuid NOT NULL REFERENCES `+accountIdentities+` ON DELETE CASCADE,
 PRIMARY KEY(task_id,context_id));
 CREATE INDEX ON `+taskContexts+`(context_id,task_id);
 ALTER TABLE `+recordInbox+` DROP CONSTRAINT inbox_category_check,DROP CONSTRAINT inbox_check,
 ADD CONSTRAINT inbox_category_check CHECK(category IN ('mention','reply','favorite','task_assignment','task_reminder','task_digest')),
 ADD CONSTRAINT inbox_check CHECK(category IN ('favorite','task_assignment','task_reminder','task_digest') OR comment_id IS NOT NULL);`)
	return err
}
