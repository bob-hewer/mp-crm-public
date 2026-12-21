package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"slices"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

const workflowActions = recordNamespace + ".workflow_actions"

func checkActionStorage(ctx context.Context, tx pgx.Tx, migrate bool) error {
	var installed bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM pg_attribute WHERE attrelid=$1::regclass
		AND attname='workflow_action_store' AND NOT attisdropped)`, accountRegistration).Scan(&installed); err != nil {
		return err
	}
	if !installed {
		if !migrate {
			return migrationNeeded("workflow actions")
		}
		if _, err := tx.Exec(ctx, `CREATE TABLE `+workflowActions+` (
			key text PRIMARY KEY, process text NOT NULL REFERENCES `+workflowDrafts+`,
			revision bigint NOT NULL CHECK(revision>0), settings jsonb NOT NULL);
			CREATE INDEX workflow_actions_process ON `+workflowActions+`(process);
			ALTER TABLE `+workflowRuns+` ADD COLUMN action_settings jsonb;
			ALTER TABLE `+accountRegistration+` ADD COLUMN workflow_action_store oid;
			UPDATE `+accountRegistration+` SET workflow_action_store='`+workflowActions+`'::regclass::oid WHERE singleton;
			ALTER TABLE `+accountRegistration+` ALTER COLUMN workflow_action_store SET NOT NULL`); err != nil {
			return err
		}
	}
	// An empty replacement would silently re-enable embedded placements.
	var valid bool
	if err := tx.QueryRow(ctx, `SELECT coalesce(workflow_action_store=to_regclass($1)::oid,false)
		FROM `+accountRegistration+` WHERE singleton`, workflowActions).Scan(&valid); err != nil {
		return err
	}
	if !valid {
		return errors.New("workflow action storage was lost or replaced")
	}
	_, err := tx.Exec(ctx, "SELECT a.key,a.process,a.revision,a.settings,r.action_settings FROM "+workflowActions+" a,"+workflowRuns+" r LIMIT 0")
	return err
}

// Both writers check both namespaces before insertion. The serializable
// transaction retries a concurrent creation under the same key.
func (t *recordTx) reserveWorkflowKey(key string) error {
	var reserved bool
	if err := t.QueryRow(t.ctx, "SELECT EXISTS(SELECT FROM "+workflowDrafts+" WHERE key=$1 UNION ALL SELECT FROM "+workflowActions+" WHERE key=$1)", key).Scan(&reserved); err != nil {
		return err
	}
	if reserved {
		return records.ErrConflict
	}
	return nil
}

func (t *recordTx) actionGrant(action string) (bool, error) {
	err := lockAdministrator(t.ctx, t.Tx, t.actor, records.ErrForbidden)
	if errors.Is(err, records.ErrForbidden) {
		return false, t.workflowGrant("actions", action)
	}
	return err == nil, err
}

// Until independently edited, an embedded action follows the active graph.
// A withdrawn process remains configurable from its saved definition.
// Standalone actions expose their own revision when a visible handler is
// active. The list never reveals which restricted handlers use an action.
const actionSource = `WITH targets AS (
	SELECT d.key,d.revision,d.active,coalesce(v.definition,d.draft) AS target
	FROM ` + workflowDrafts + ` d LEFT JOIN ` + workflowVersions + ` v ON v.key=d.key AND v.version=d.active
	WHERE d.deleted_at IS NULL
), actions AS (
	SELECT a.key,a.process,a.revision,t.active,a.settings,t.target,NULL::uuid AS outgoing_id FROM ` + workflowActions + ` a JOIN targets t ON a.process=t.key
	UNION ALL
	SELECT t.key,t.key,t.revision,t.active,t.target,t.target,NULL FROM targets t
	WHERE jsonb_array_length(t.target->'placements')>0 AND NOT EXISTS(SELECT FROM ` + workflowActions + ` a WHERE a.key=t.key)
	UNION ALL
	SELECT a.key,NULL,a.revision,CASE WHEN r.active THEN r.revision ELSE 0 END,a.settings,
		jsonb_build_object('object',r.object_key,'label',r.label),r.id
	FROM ` + workflowActions + ` a JOIN ` + outgoingRules + ` r ON r.id=a.outgoing_id
	WHERE $6
	UNION ALL
	SELECT a.key,NULL,a.revision,CASE WHEN EXISTS (
		SELECT FROM (` + activeActionSubscribers + `) s WHERE s.action_key=a.key AND
		($1 OR ((s.process<>'' AND $7 OR s.outgoing_id<>'' AND $6) AND (s.object_key='' OR s.object_key=ANY($2::text[]))))
	) THEN a.revision ELSE 0 END,a.settings,NULL,NULL
	FROM ` + workflowActions + ` a WHERE a.process IS NULL AND a.outgoing_id IS NULL
) SELECT key,coalesce(process,''),revision,active,settings,coalesce(outgoing_id::text,''),
	CASE WHEN outgoing_id IS NOT NULL THEN target->>'label' ELSE '' END FROM actions
WHERE ($1::boolean OR ((target IS NULL OR target->>'object'=ANY($2::text[]) OR outgoing_id IS NOT NULL AND target->>'object'='')
	AND (settings->>'scope'='global' OR settings->>'object'=ANY($2::text[]))
	AND coalesce(target->'trigger','{}'::jsonb)='{}'::jsonb))`

func (t *recordTx) managedActions(key, cursor string, limit int) ([]workflows.ManagedAction, error) {
	admin, err := t.actionGrant("read")
	if err != nil {
		return nil, err
	}
	var objects []string
	if !admin {
		for name := range t.cat.RecordObjects() {
			allowed, err := t.actionObject(name)
			if err != nil {
				return nil, err
			}
			if allowed {
				objects = append(objects, name)
			}
		}
	}
	hooks, err := checkResource(t.ctx, t.Tx, t.cat, t.actor, "admin", "outgoing", "read", "")
	if err != nil {
		return nil, err
	}
	graphs, err := checkResource(t.ctx, t.Tx, t.cat, t.actor, "admin", "automations", "read", "")
	if err != nil {
		return nil, err
	}
	rows, err := t.Query(t.ctx, actionSource+` AND ($3='' OR key=$3) AND key>$4 ORDER BY key LIMIT $5`, admin, objects, key, cursor, limit, admin || hooks, graphs)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (workflows.ManagedAction, error) {
		var a workflows.ManagedAction
		err := row.Scan(&a.Key, &a.Process, &a.Revision, &a.Published, &a.Settings, &a.OutgoingID, &a.OutgoingLabel)
		return a, err
	})
}

func (r *RecordRepository) ManagedActions(ctx context.Context, p access.Principal, cursor string, limit int) (out workflows.Page[workflows.ManagedAction], err error) {
	if limit < 1 || limit > records.MaxRequestRecords || cursor != "" && !workflows.ValidName(cursor) {
		return out, records.ErrInvalid
	}
	err = r.run(ctx, p, func(t *recordTx) error {
		items, err := t.managedActions("", cursor, limit+1)
		if err != nil {
			return err
		}
		out.Items = items
		if len(items) > limit {
			out.Items = items[:limit]
			out.NextCursor = items[limit-1].Key
		}
		return nil
	})
	return
}

func (r *RecordRepository) ManagedAction(ctx context.Context, p access.Principal, key string) (out workflows.ManagedAction, err error) {
	if !workflows.ValidName(key) {
		return out, records.ErrInvalid
	}
	err = r.run(ctx, p, func(t *recordTx) error {
		items, err := t.managedActions(key, "", 1)
		if err != nil {
			return err
		}
		if len(items) == 0 {
			return records.ErrNotFound
		}
		out = items[0]
		return nil
	})
	return
}

func (r *RecordRepository) SaveAction(ctx context.Context, p access.Principal, key string, edit workflows.ActionEdit) (out workflows.ManagedAction, err error) {
	process := workflows.ValidName(edit.Process) && edit.OutgoingID == ""
	outgoing := records.ValidID(edit.OutgoingID) && edit.Process == ""
	standalone := edit.Process == "" && edit.OutgoingID == ""
	if !workflows.ValidName(key) || !process && !outgoing && !standalone || edit.Revision < 0 {
		return out, records.ErrInvalid
	}
	err = r.runMutation(ctx, p, "", func(t *recordTx) error {
		grant := "update"
		if edit.Revision == 0 {
			grant = "create"
		}
		admin, err := t.actionGrant(grant)
		if err != nil {
			return err
		}
		if err := edit.Settings.Validate(t.cat); err != nil {
			return err
		}
		if edit.Revision == 0 {
			if err := t.reserveWorkflowKey(key); err != nil {
				return err
			}
		}
		if standalone {
			var err error
			out, err = r.saveStandaloneAction(t, key, edit, admin)
			return err
		}
		if edit.OutgoingID != "" {
			var err error
			out, err = r.saveOutgoingAction(t, key, edit)
			return err
		}
		var target workflows.Definition
		var revision, active int64
		err = t.QueryRow(ctx, `SELECT d.revision,d.active,coalesce(v.definition,d.draft) FROM `+workflowDrafts+` d
			LEFT JOIN `+workflowVersions+` v ON d.key=v.key AND d.active=v.version
			WHERE d.key=$1 AND d.deleted_at IS NULL FOR UPDATE OF d`, edit.Process).Scan(&revision, &active, &target)
		if err != nil {
			return err
		}
		if !admin {
			allowed, err := t.actionObject(target.Object)
			if err != nil {
				return err
			}
			if !allowed || !target.Trigger.Empty() {
				return records.ErrForbidden
			}
		}
		if active != 0 {
			if err := edit.Settings.CheckTarget(target); err != nil {
				return err
			}
		} else if err := edit.Settings.CheckObject(target.Object); err != nil {
			return err
		}
		raw, err := json.Marshal(edit.Settings)
		if err != nil || len(raw) > workflows.MaxBytes {
			return records.ErrInvalid
		}
		out = workflows.ManagedAction{Key: key, Published: active, ActionEdit: edit}
		// A first save of an embedded action compares the graph revision.
		// Once detached, only the action revision participates in edits.
		if edit.Revision != 0 {
			var oldObject, oldScope string
			err = t.QueryRow(ctx, "SELECT settings->>'object',settings->>'scope' FROM "+workflowActions+" WHERE key=$1 AND process=$2 AND revision=$3", key, edit.Process, edit.Revision).Scan(&oldObject, &oldScope)
			if err == nil {
				if !admin && oldScope != "global" && oldObject != target.Object {
					allowed, err := t.actionObject(oldObject)
					if err != nil {
						return err
					}
					if !allowed {
						return records.ErrForbidden
					}
				}
				err = t.QueryRow(ctx, "UPDATE "+workflowActions+" SET settings=$4, revision=revision+1 WHERE key=$1 AND process=$2 AND revision=$3 RETURNING revision", key, edit.Process, edit.Revision, raw).Scan(&out.Revision)
				if errors.Is(err, pgx.ErrNoRows) {
					return records.ErrConflict
				}
				return err
			}
			if !errors.Is(err, pgx.ErrNoRows) {
				return err
			}
			if key != edit.Process || edit.Revision != revision || len(target.Placements) == 0 {
				return records.ErrConflict
			}
		}
		err = t.QueryRow(ctx, "INSERT INTO "+workflowActions+" (key,process,revision,settings) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING revision", key, edit.Process, edit.Revision+1, raw).Scan(&out.Revision)
		if errors.Is(err, pgx.ErrNoRows) {
			return records.ErrConflict
		}
		return err
	})
	return
}

func (r *RecordRepository) saveStandaloneAction(t *recordTx, key string, edit workflows.ActionEdit, admin bool) (workflows.ManagedAction, error) {
	var out workflows.ManagedAction
	if edit.Settings.Scope != "global" {
		if err := t.allow(edit.Settings.Object, "read"); err != nil {
			return out, err
		}
	}
	raw, err := json.Marshal(edit.Settings)
	if err != nil || len(raw) > workflows.MaxBytes {
		return out, records.ErrInvalid
	}
	if edit.Revision == 0 {
		err = t.QueryRow(t.ctx, "INSERT INTO "+workflowActions+" (key,settings,revision) VALUES ($1,$2,1) ON CONFLICT DO NOTHING RETURNING revision", key, raw).Scan(&out.Revision)
	} else {
		// Moving an action to another object or to global scope cannot
		// bypass access to the original object or remove a legacy target.
		var oldObject string
		err = t.QueryRow(t.ctx, "SELECT settings->>'object' FROM "+workflowActions+`
			WHERE key=$1 AND revision=$2 AND process IS NULL AND outgoing_id IS NULL FOR UPDATE`, key, edit.Revision).Scan(&oldObject)
		if errors.Is(err, pgx.ErrNoRows) {
			return out, records.ErrConflict
		}
		if err != nil {
			return out, err
		}
		if !admin && oldObject != "" && oldObject != edit.Settings.Object {
			if err := t.allow(oldObject, "read"); err != nil {
				return out, err
			}
		}
		if err := r.checkActionSubscribers(t, key, edit.Settings); err != nil {
			return out, err
		}
		err = t.QueryRow(t.ctx, "UPDATE "+workflowActions+" SET settings=$2,revision=revision+1 WHERE key=$1 RETURNING revision", key, raw).Scan(&out.Revision)
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return out, records.ErrConflict
	}
	if err != nil {
		return out, err
	}
	out.Key, out.Settings = key, edit.Settings
	if edit.Revision != 0 {
		// Report activation exactly as a subsequent read by this editor
		// would, without disclosing a subscriber the editor cannot see.
		items, err := t.managedActions(key, "", 1)
		if err != nil && !errors.Is(err, records.ErrForbidden) {
			return out, err
		}
		if len(items) > 0 {
			out.Published = items[0].Published
		}
	}
	return out, nil
}

func actionVisible(p access.Principal, placements []string) bool {
	if p.KeyID != "" {
		return slices.Contains(placements, "api")
	}
	return slices.Contains(placements, "button")
}

// A button prompts for the published process inputs. The action's additional
// parameters belong to integrations, even when both launch methods are enabled.
func launchSettings(p access.Principal, params workflows.Parameters, settings workflows.ActionSettings) workflows.ActionSettings {
	if p.KeyID == "" {
		settings.Parameters = params
	}
	return settings
}
