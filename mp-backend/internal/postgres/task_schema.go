package postgres

import (
	"context"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/metadata"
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
	if err := tx.QueryRow(ctx, "SELECT to_regclass($1) IS NOT NULL", taskState).Scan(&installed); err != nil {
		return err
	}
	if !installed {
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
		if err != nil {
			return err
		}
	}
	// Previous installations only recorded plain links. Never infer a root
	// from the number of links or the legacy snapshot flag alone.
	var upgraded bool
	if err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT FROM pg_attribute WHERE attrelid=$1::regclass AND attname='crm_root' AND NOT attisdropped)", taskContexts).Scan(&upgraded); err != nil || upgraded {
		return err
	}
	_, err := tx.Exec(ctx, `ALTER TABLE `+taskContexts+` ADD COLUMN crm_root boolean NOT NULL DEFAULT false;
 CREATE UNIQUE INDEX ON `+taskContexts+`(context_id) WHERE crm_root;
 CREATE UNIQUE INDEX ON `+taskContexts+`(task_id) WHERE crm_root;`)
	return err
}

// Earlier archive restores used hidden snapshots. Promote each value only
// when adding its native field. A later NULL may mean a deliberate reset.
func upgradeTaskSnapshots(ctx context.Context, tx pgx.Tx, prior *metadata.Catalog, task metadata.Object) error {
	if prior == nil {
		return nil
	}
	added := func(source, target, kind string) bool {
		_, _, exists := prior.RecordField("Task", target)
		old, _, ok := prior.RecordField("Task", source)
		return !exists && ok && old.Type == kind && string(old.Settings["hidden"]) == "true" &&
			task.Fields[source].Type == kind && task.Fields[target].Type == kind &&
			string(task.Fields[target].Settings["editability"]) == `"read_only"`
	}
	promote := func(source, target, condition string) error {
		_, err := tx.Exec(ctx, "UPDATE "+objectTable("Task")+" t SET "+attr(target)+"=t."+attr(source)+
			" WHERE t."+attr(target)+" IS NULL AND t."+attr(source)+" IS NOT NULL"+
			" AND EXISTS (SELECT FROM "+accountRegistration+" WHERE singleton AND archive_restored)"+condition)
		return err
	}
	if added("importedCrmRoot", "isCrmRoot", "boolean") {
		// Only task_contexts.crm_root can confer ownership of a CRM link.
		if err := promote("importedCrmRoot", "isCrmRoot", ""); err != nil {
			return err
		}
	}
	if task.Fields["status"].Type == "enum" && added("importedCompletedAt", "completedAt", "datetime") {
		// Reopening and completing the task again invalidates its snapshot.
		return promote("importedCompletedAt", "completedAt", " AND t."+attr("status")+`='completed'
 AND NOT EXISTS (SELECT FROM `+recordChanges+` h WHERE h.record_id=t.id AND h.object_key='Task'
   AND h.action IN ('update','restore') AND h.changed_at>t.`+attr("importedCompletedAt")+`
   AND h.values_after->'columns' ? 'status'
   AND h.values_before->'columns'->'status' IS DISTINCT FROM h.values_after->'columns'->'status')`)
	}
	return nil
}

// Older versions queued creation at the successor's start. Move only
// untouched tickets for the current generation, preserving retry delays,
// the original admission receipt and the planned series dates.
func upgradeQueuedRepeats(ctx context.Context, tx pgx.Tx) error {
	var pending bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM mpcrm_jobs.jobs
 WHERE kind=$1 AND state='queued' AND attempts=0 AND payload->>'Kind'='repeat')`, TaskJobKind).Scan(&pending); err != nil || !pending {
		return err
	}
	_, err := tx.Exec(ctx, `UPDATE mpcrm_jobs.jobs j SET due=CASE
 WHEN o.`+attr("status")+`='completed' THEN statement_timestamp()
 ELSE coalesce(o.`+attr("deadline")+`,o.`+attr("end")+`,o.`+attr("start")+`) END
 FROM `+taskState+` s JOIN `+objectTable("Task")+` o USING(id)
 WHERE j.kind=$1 AND j.state='queued' AND j.attempts=0
 AND j.payload->>'Kind'='repeat' AND j.payload->>'ID'=s.id::text
 AND j.payload->>'Revision'=s.generation::text AND NOT s.advanced
 AND j.requested_start=s.next_at AND j.due=s.next_at`, TaskJobKind)
	return err
}
