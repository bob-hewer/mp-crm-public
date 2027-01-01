package postgres

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"maps"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
	"mpcrm/internal/iam"
)

const workflowDrafts = recordNamespace + ".workflow_drafts"
const workflowVersions = recordNamespace + ".workflow_versions"
const workflowRuns = recordNamespace + ".workflow_runs"
const workflowHistory = recordNamespace + ".workflow_steps"

// Keep drafts separate from immutable published definitions. The run row
// holds the continuation including the current wait. Step history is append-only.
func checkWorkflows(ctx context.Context, tx pgx.Tx, migrate bool) error {
	var installed bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM pg_attribute WHERE attrelid=$1::regclass AND attname='workflow_store' AND NOT attisdropped)`, accountRegistration).Scan(&installed); err != nil {
		return err
	}
	if !installed {
		_, err := tx.Exec(ctx, `CREATE TABLE `+workflowDrafts+`(
    key text PRIMARY KEY,revision bigint NOT NULL CHECK(revision>0),draft jsonb NOT NULL,
    active bigint NOT NULL DEFAULT 0,deleted_at timestamptz);
 CREATE TABLE `+workflowVersions+`(
    key text NOT NULL REFERENCES `+workflowDrafts+`, version bigint NOT NULL, definition jsonb NOT NULL,
    bindings jsonb NOT NULL, publisher uuid NOT NULL, PRIMARY KEY(key,version));
 CREATE TABLE `+workflowRuns+`(
    id uuid PRIMARY KEY,key text NOT NULL,version bigint NOT NULL,
    actor uuid NOT NULL,credential text NOT NULL,request_key text,fingerprint bytea,
    status text NOT NULL CHECK(status IN ('pending','running','waiting','completed','failed','cancelled')),
    node text NOT NULL, iteration integer NOT NULL DEFAULT 0, parent uuid, cause text NOT NULL,
    depth smallint NOT NULL, assignee uuid, wake_at timestamptz, frame jsonb NOT NULL,
    attempt int NOT NULL DEFAULT 0, acl_revision bigint, model text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY(key,version) REFERENCES `+workflowVersions+`,
    UNIQUE(actor,request_key));
 CREATE INDEX workflow_waits ON `+workflowRuns+`(assignee,created_at) WHERE status='waiting';
 CREATE INDEX workflow_children ON `+workflowRuns+`(parent) WHERE parent IS NOT NULL;
 CREATE TABLE `+workflowHistory+`(
    seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    run_id uuid NOT NULL REFERENCES `+workflowRuns+`, node text NOT NULL, iteration integer NOT NULL,
    status text NOT NULL,child text NOT NULL,delivery text NOT NULL,at timestamptz NOT NULL DEFAULT clock_timestamp());
 CREATE INDEX workflow_step_history ON `+workflowHistory+`(run_id,seq);
 ALTER TABLE `+accountRegistration+` ADD COLUMN workflow_store oid;
 UPDATE `+accountRegistration+` SET workflow_store='`+workflowRuns+`'::regclass::oid WHERE singleton;
 ALTER TABLE `+accountRegistration+` ALTER COLUMN workflow_store SET NOT NULL`)
		if err != nil {
			return err
		}
	}
	var valid bool
	if err := tx.QueryRow(ctx, `SELECT coalesce(workflow_store=to_regclass($1)::oid,false) FROM `+accountRegistration+` WHERE singleton`, workflowRuns).Scan(&valid); err != nil {
		return err
	}
	if !valid {
		return errors.New("workflow storage was lost or replaced")
	}
	// Startup verifies the previous installation in a read-only transaction.
	// Request the upgrade before probing any members added by that upgrade.
	var hasDeletion bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM pg_attribute WHERE attrelid=$1::regclass
		AND attname='deleted_at' AND NOT attisdropped)`, workflowDrafts).Scan(&hasDeletion); err != nil {
		return err
	}
	if !hasDeletion {
		if !migrate {
			return migrationNeeded("workflow drafts")
		}
		if _, err := tx.Exec(ctx, "ALTER TABLE "+workflowDrafts+" ADD COLUMN deleted_at timestamptz"); err != nil {
			return err
		}
		if err := migrateWorkflowLoops(ctx, tx); err != nil {
			return err
		}
	}
	var bound bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM pg_attribute WHERE attrelid=$1::regclass AND attname='task_id' AND NOT attisdropped)`, workflowRuns).Scan(&bound); err != nil {
		return err
	}
	if !bound {
		if !migrate {
			return migrationNeeded("workflow assignments")
		}
		if _, err := tx.Exec(ctx, "ALTER TABLE "+workflowRuns+" ADD COLUMN task_id uuid; CREATE UNIQUE INDEX workflow_wait_task ON "+workflowRuns+"(task_id) WHERE task_id IS NOT NULL"); err != nil {
			return err
		}
	}
	if err := checkWorkflowVersions(ctx, tx, migrate); err != nil {
		return err
	}
	if err := checkActionStorage(ctx, tx, migrate); err != nil {
		return err
	}
	if migrate {
		if _, err := tx.Exec(ctx, `CREATE INDEX IF NOT EXISTS workflow_actor_history ON `+workflowRuns+` (actor,created_at DESC,id DESC) INCLUDE (key,version) WHERE credential=''`); err != nil {
			return err
		}
	}
	_, err := tx.Exec(ctx, `SELECT d.active,d.deleted_at,v.bindings,r.frame,s.delivery FROM `+workflowDrafts+` d,`+workflowVersions+` v,`+workflowRuns+` r,`+workflowHistory+` s LIMIT 0`)
	return err
}

func (r *RecordRepository) WithWorkflowTransport(http workflows.Transport) *RecordRepository {
	copy := *r
	copy.workflowHTTP = http
	return &copy
}

func (r *RecordRepository) WithWorkflowRequests(requests integrations.WorkflowRequests) *RecordRepository {
	copy := *r
	requests.Origins = slices.Clone(requests.Origins)
	copy.workflowRequests = requests
	return &copy
}

func (r *RecordRepository) WorkflowHTTPOrigins(ctx context.Context, p access.Principal) ([]string, error) {
	err := r.run(ctx, p, func(t *recordTx) error { return lockAdministrator(ctx, t.Tx, p, records.ErrForbidden) })
	if err != nil {
		return nil, err
	}
	return append([]string{}, r.workflowRequests.Origins...), nil
}

type workflowEditor int

const (
	actionEditor workflowEditor = iota
	graphEditor
	workflowAdmin
)

func (t *recordTx) workflowGrant(resource, action string) error {
	return requirePublishedSettings(t.ctx, t.Tx, t.cat, t.actor, resource, action, records.ErrForbidden)
}

// Actions and automations share storage, not grants. A graph reader sees the
// complete draft so an unchanged action can survive a graph edit.
func (t *recordTx) workflowEditor(action string) (workflowEditor, error) {
	err := lockAdministrator(t.ctx, t.Tx, t.actor, records.ErrForbidden)
	if !errors.Is(err, records.ErrForbidden) {
		return workflowAdmin, err
	}
	if err := t.workflowGrant("automations", action); !errors.Is(err, records.ErrForbidden) {
		return graphEditor, err
	}
	return actionEditor, t.workflowGrant("actions", action)
}

func (t *recordTx) actionObject(object string) (bool, error) {
	if !t.cat.HasRecordObject(object) || !t.cat.ObjectUse(object).Visible {
		return false, nil
	}
	d, err := t.decision(object)
	return d.AllowsObject(object, "read"), err
}

func (t *recordTx) checkManualAction(d workflows.Definition) error {
	if len(d.Placements) == 0 || !d.Trigger.Empty() {
		return records.ErrForbidden
	}
	allowed, err := t.actionObject(d.Object)
	if err != nil {
		return err
	}
	if !allowed {
		return records.ErrForbidden
	}
	return nil
}

func actionSettings(d workflows.Definition) workflows.Definition {
	return workflows.Definition{Label: d.Label, Object: d.Object, Scope: d.Scope, Placements: d.Placements,
		Button: d.Button, Parameters: d.Parameters, Nodes: map[string]workflows.Node{}}
}

// A deactivation clears active but keeps all publications. The primary key
// supplies the newest version without scanning the graph history.
const workflowDraftSource = ` FROM ` + workflowDrafts + ` d
	LEFT JOIN ` + workflowVersions + ` v ON d.key=v.key AND d.active=v.version
	LEFT JOIN LATERAL (
		SELECT version,functional_version,definition->'trigger'->>'webhookKey' AS webhook,definition->>'actionKey' AS action_key
		FROM ` + workflowVersions + ` WHERE key=d.key AND d.active=0 ORDER BY version DESC LIMIT 1
	) previous ON true`

func (r *RecordRepository) WorkflowDrafts(ctx context.Context, p access.Principal, cursor string, limit int) (out workflows.Page[workflows.DraftSummary], err error) {
	if limit < 1 || limit > records.MaxRequestRecords || cursor != "" && !workflows.ValidName(cursor) {
		return out, records.ErrInvalid
	}
	err = r.run(ctx, p, func(t *recordTx) error {
		editor, err := t.workflowEditor("read")
		if err != nil {
			return err
		}
		var objects []string
		if editor == actionEditor {
			for key := range t.cat.RecordObjects() {
				allowed, err := t.actionObject(key)
				if err != nil {
					return err
				}
				if allowed {
					objects = append(objects, key)
				}
			}
		}
		// Pipeline editors bind the active version even after the draft
		// changes its object, label or trigger.
		rows, err := t.Query(ctx, `SELECT d.key,d.draft->>'label',d.draft->>'object',d.revision,d.active,d.working_version,coalesce(v.functional_version,0),coalesce(previous.functional_version,0),
			coalesce(v.definition->>'label',''),coalesce(v.definition->>'object',''),
			coalesce((v.definition->'trigger'->>'pipeline')::boolean,false),
			d.draft->>'scope',coalesce(d.draft->'placements','[]'::jsonb),coalesce(d.draft->'button','{}'::jsonb),
			coalesce(v.definition->>'scope',''),
			coalesce(d.draft->'trigger'->>'webhookKey','')<>'',
			coalesce(v.definition->'trigger'->>'webhookKey','')<>'',
			coalesce(jsonb_array_length(d.draft->'placements'),0)>0 AND coalesce(d.draft->'trigger','{}'::jsonb)<>'{}'::jsonb,
			coalesce(previous.version,0),coalesce(previous.webhook,'')<>'',
			coalesce(v.definition->'parameters','{}'::jsonb)<>'{}'::jsonb,
			coalesce(d.draft->>'actionKey',''),coalesce(v.definition->>'actionKey','')<>'',coalesce(previous.action_key,'')<>'',
 CASE WHEN $3 AND (v.definition->'trigger'->>'pipeline')::boolean THEN v.definition END`+workflowDraftSource+`
			WHERE d.deleted_at IS NULL AND d.key>$1 AND ($3::boolean OR (d.draft->>'object'=ANY($4::text[])
			 AND jsonb_array_length(d.draft->'placements')>0 AND coalesce(d.draft->'trigger','{}'::jsonb)='{}'::jsonb))
			ORDER BY d.key LIMIT $2`, cursor, limit+1, editor != actionEditor, objects)
		if err != nil {
			return err
		}
		out.Items, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (workflows.DraftSummary, error) {
			var item workflows.DraftSummary
			var active *workflows.Definition
			err := row.Scan(&item.Key, &item.Label, &item.Object, &item.Revision, &item.Published, &item.WorkingVersion, &item.ActiveVersion, &item.PreviousFunctionalVersion,
				&item.PublishedLabel, &item.PublishedObject, &item.Pipeline, &item.Scope, &item.Placements, &item.Button,
				&item.PublishedScope, &item.Webhook, &item.PublishedWebhook, &item.Combined, &item.PreviousVersion, &item.PreviousWebhook,
				&item.HasPublishedInputs, &item.ActionKey, &item.PublishedAction, &item.PreviousAction, &active)
			if active != nil {
				item.BeforeSave = t.canPrepare(*active)
			}
			return item, err
		})
		if editor == actionEditor {
			for i := range out.Items {
				item := &out.Items[i]
				item.PublishedLabel, item.PublishedObject, item.PublishedScope, item.Pipeline = "", "", "", false
				item.PublishedWebhook, item.HasPublishedInputs = false, false
				item.PreviousVersion, item.PreviousWebhook = 0, false
				item.ActionKey, item.PublishedAction, item.PreviousAction = "", false, false
			}
		}
		if len(out.Items) > limit {
			out.Items = out.Items[:limit]
			out.NextCursor = out.Items[limit-1].Key
		}
		return err
	})
	return
}

func (t *recordTx) workflowDraft(key string, lock bool) (workflows.Draft, error) {
	query := `SELECT d.revision,d.active,d.working_version,coalesce(v.functional_version,0),coalesce(previous.functional_version,0),d.draft,coalesce(v.definition->'trigger'->>'webhookKey','')<>'',
		coalesce(previous.version,0),coalesce(previous.webhook,'')<>'',coalesce(v.definition->>'actionKey','')<>''` + workflowDraftSource + `
		WHERE d.key=$1 AND d.deleted_at IS NULL`
	if lock {
		query += " FOR UPDATE OF d"
	}
	var d workflows.Draft
	err := t.QueryRow(t.ctx, query, key).Scan(&d.Revision, &d.Published, &d.WorkingVersion, &d.ActiveVersion, &d.PreviousFunctionalVersion, &d.Definition, &d.PublishedWebhook, &d.PreviousVersion, &d.PreviousWebhook, &d.PublishedAction)
	return d, err
}

func (r *RecordRepository) WorkflowDraft(ctx context.Context, p access.Principal, key string) (workflows.Draft, error) {
	return r.WorkflowVersion(ctx, p, key, 0)
}

func (r *RecordRepository) WorkflowVersion(ctx context.Context, p access.Principal, key string, version int64) (workflows.Draft, error) {
	var d workflows.Draft
	err := r.run(ctx, p, func(t *recordTx) error {
		editor, err := t.workflowEditor("read")
		if err != nil {
			return err
		}
		d, err = t.workflowDraft(key, false)
		if err != nil {
			return err
		}
		if editor == actionEditor {
			if version != 0 {
				return records.ErrForbidden
			}
			if err := t.checkManualAction(d.Definition); err != nil {
				return err
			}
			d.Definition = actionSettings(d.Definition)
			d.PublishedWebhook = false
			d.PublishedAction = false
			d.PreviousVersion, d.PreviousWebhook = 0, false
		} else if d.Published != 0 && d.ActiveVersion != d.WorkingVersion {
			var inputs workflows.PublishedInputs
			err = t.QueryRow(ctx, "SELECT definition->>'label',definition->>'scope',definition->'parameters' FROM "+workflowVersions+" WHERE key=$1 AND version=$2", key, d.Published).
				Scan(&inputs.Label, &inputs.Scope, &inputs.Parameters)
			if err != nil {
				return err
			}
			d.PublishedInputs = &inputs
		}
		if editor != actionEditor {
			if version != 0 {
				var plan workflows.Plan
				if err := t.QueryRow(ctx, "SELECT definition FROM "+workflowVersions+" WHERE key=$1 AND functional_version=$2 ORDER BY version LIMIT 1", key, version).Scan(&plan); err != nil {
					return err
				}
				d.Definition, err = plan.PublicationDefinition()
				if err != nil {
					return err
				}
			}
			if err := t.QueryRow(ctx, "SELECT ARRAY(SELECT DISTINCT functional_version FROM "+workflowVersions+" WHERE key=$1 ORDER BY functional_version DESC)", key).Scan(&d.Versions); err != nil {
				return err
			}
			return t.workflowIntegrationLabels(&d)
		}
		return nil
	})
	if err != nil {
		return workflows.Draft{}, err
	}
	return d, err
}

func actionChanged(before, after workflows.Definition) bool {
	if len(before.Placements) == 0 && len(after.Placements) == 0 {
		return false
	}
	return !slices.Equal(before.Placements, after.Placements) ||
		before.Button != after.Button || !maps.EqualFunc(before.Parameters, after.Parameters, workflows.Parameter.Equal) ||
		before.Scope != after.Scope || before.Object != after.Object
}

func (t *recordTx) checkActionEdit(before, after workflows.Definition) error {
	// A draft can refer to a not-yet-complete action. Check compatibility
	// only when publishing the graph that will actually receive launches.
	if before.ActionKey != after.ActionKey {
		if err := t.subscriptionGrant(); err != nil {
			return err
		}
	}
	if !actionChanged(before, after) {
		return nil
	}
	action := "update"
	if len(before.Placements) == 0 {
		action = "create"
	}
	if err := t.workflowGrant("actions", action); err != nil {
		return err
	}
	for _, d := range []workflows.Definition{before, after} {
		if len(d.Placements) == 0 {
			continue
		}
		allowed, err := t.actionObject(d.Object)
		if err != nil {
			return err
		}
		if !allowed {
			return records.ErrForbidden
		}
	}
	return nil
}

// Action-only readers submit an empty graph. A graph reader who may only
// edit the action can also return the original graph, but cannot change it.
func (t *recordTx) mergeManualAction(before, after workflows.Definition, create, readGraph bool) (workflows.Definition, error) {
	if err := t.checkManualAction(after); err != nil {
		return workflows.Definition{}, err
	}
	if !create {
		if err := t.checkManualAction(before); err != nil {
			return workflows.Definition{}, err
		}
	}
	merged := actionSettings(after)
	if !create {
		merged.Nodes, merged.Start = before.Nodes, before.Start
		merged.TriggerPosition = before.TriggerPosition
		merged.SuppressTriggers, merged.Compensation = before.SuppressTriggers, before.Compensation
		// The action projection cannot complete a missing incoming webhook.
		merged.DraftTrigger = before.DraftTrigger
	}
	if len(after.Nodes) != 0 || after.Start != "" || after.TriggerPosition != nil || after.SuppressTriggers || after.Compensation != "" {
		if !readGraph || create {
			return workflows.Definition{}, records.ErrForbidden
		}
		raw, err := json.Marshal(after)
		original, originalErr := json.Marshal(merged)
		if err != nil || originalErr != nil || !bytes.Equal(raw, original) {
			return workflows.Definition{}, records.ErrForbidden
		}
	}
	return merged, nil
}

// A user may be allowed to write graphs but only read action settings.
// Saving that projection must preserve the undisclosed graph.
func (t *recordTx) workflowEdit(editor workflowEditor, current workflows.Draft, next workflows.Definition) (workflows.Definition, bool, error) {
	if editor == workflowAdmin {
		return next, true, nil
	}
	err := t.workflowGrant("automations", "read")
	if err != nil && !errors.Is(err, records.ErrForbidden) {
		return workflows.Definition{}, false, err
	}
	readGraph := err == nil
	projection := !readGraph && current.Revision != 0 && len(next.Placements) != 0 && len(next.Nodes) == 0 && next.Start == ""
	if editor == graphEditor {
		if !projection {
			return next, readGraph, t.checkActionEdit(current.Definition, next)
		}
		if err := t.workflowGrant("actions", "update"); err != nil {
			return workflows.Definition{}, false, err
		}
	}
	merged, err := t.mergeManualAction(current.Definition, next, current.Revision == 0, readGraph)
	return merged, readGraph, err
}

func (r *RecordRepository) SaveWorkflow(ctx context.Context, p access.Principal, key string, d workflows.Draft) (workflows.Draft, error) {
	if err := d.Definition.ValidateDraft(); err != nil {
		return workflows.Draft{}, err
	}
	if !workflows.ValidName(key) || d.Revision < 0 {
		return workflows.Draft{}, records.ErrInvalid
	}
	expected, submitted := d.Revision, d.Definition
	published := d.ExpectedPublished
	d.ExpectedPublished = nil
	err := r.runMutation(ctx, p, "", func(t *recordTx) error {
		action := "update"
		if expected == 0 {
			action = "create"
		}
		editor, err := t.workflowEditor(action)
		if err != nil {
			return err
		}
		var current workflows.Draft
		if expected != 0 {
			current, err = t.workflowDraft(key, true)
			if errors.Is(err, pgx.ErrNoRows) || err == nil && current.Revision != expected {
				return records.ErrConflict
			}
			if err != nil {
				return err
			}
		}
		// First publication can keep the same revision. Compare the active
		// version under the same draft row lock as the revision check.
		if published != nil && *published != current.Published {
			return records.ErrConflict
		}
		def, readGraph, err := t.workflowEdit(editor, current, submitted)
		if err != nil {
			return err
		}
		d.PublishedInputs = nil
		d.Definition = submitted
		d.PublishedWebhook = readGraph && current.PublishedWebhook
		d.PublishedAction = readGraph && current.PublishedAction
		d.PreviousVersion, d.PreviousWebhook = 0, false
		if readGraph {
			d.Definition = def
			d.PreviousVersion, d.PreviousWebhook = current.PreviousVersion, current.PreviousWebhook
		}
		raw, err := json.Marshal(def)
		if err != nil || len(raw) > workflows.MaxBytes {
			return records.ErrInvalid
		}
		d.ActiveVersion = current.ActiveVersion
		d.PreviousFunctionalVersion = current.PreviousFunctionalVersion
		d.WorkingVersion = max(1, current.WorkingVersion)
		if current.WorkingVersion > 0 && current.WorkingVersion == max(current.ActiveVersion, current.PreviousFunctionalVersion) && !sameWorkflow(def, current.Definition) {
			d.WorkingVersion++
		}
		var row pgx.Row
		if expected == 0 {
			if err := t.reserveWorkflowKey(key); err != nil {
				return err
			}
			row = t.QueryRow(ctx, "INSERT INTO "+workflowDrafts+"(key,revision,draft) VALUES($1,1,$2) ON CONFLICT DO NOTHING RETURNING revision,active", key, raw)
		} else {
			row = t.QueryRow(ctx, "UPDATE "+workflowDrafts+" SET revision=revision+1,draft=$2,working_version=$4 WHERE key=$1 AND revision=$3 RETURNING revision,active", key, raw, expected, d.WorkingVersion)
		}
		err = row.Scan(&d.Revision, &d.Published)
		if errors.Is(err, pgx.ErrNoRows) {
			return records.ErrConflict
		}
		if err == nil && readGraph {
			return t.workflowIntegrationLabels(&d)
		}
		return err
	})
	if err != nil {
		return workflows.Draft{}, err
	}
	return d, nil
}

type process struct {
	Key     string
	Version int64
	workflows.Plan
	Children  map[string]int64
	Publisher string
}

const activeProcesses = `SELECT v.key,v.version,v.definition,v.bindings,v.publisher::text FROM ` + workflowVersions + ` v JOIN ` + workflowDrafts + ` d ON v.key=d.key AND v.version=d.active`

func (d *process) scan(row pgx.Row) error {
	return row.Scan(&d.Key, &d.Version, &d.Plan, &d.Children, &d.Publisher)
}

func (t *recordTx) process(key string, version int64) (process, error) {
	var d process
	if version == 0 {
		err := d.scan(t.QueryRow(t.ctx, activeProcesses+" WHERE v.key=$1", key))
		return d, err
	}
	err := d.scan(t.QueryRow(t.ctx, "SELECT key,version,definition,bindings,publisher::text FROM "+workflowVersions+" WHERE key=$1 AND version=$2", key, version))
	return d, err
}

type publicationSource struct {
	draft    workflows.Draft
	graph    workflows.Definition
	bindings map[string]int64
}

func (t *recordTx) workflowPublication(key string, change workflows.Publication, lock bool) (*publicationSource, error) {
	editor, err := t.workflowEditor("read")
	if err != nil {
		return nil, err
	}
	if editor == actionEditor {
		return nil, records.ErrForbidden
	}
	if editor != workflowAdmin {
		for _, resource := range []string{"automations", "triggers"} {
			if err := t.workflowGrant(resource, "update"); err != nil {
				return nil, err
			}
		}
	}
	d, err := t.workflowDraft(key, lock)
	if err != nil {
		return nil, err
	}
	resumeVersion, active := change.ResumeVersion, change.Active
	if d.Revision != change.Revision || change.ExpectedPublished != nil && d.Published != *change.ExpectedPublished ||
		resumeVersion != 0 && d.PreviousVersion != resumeVersion {
		return nil, records.ErrConflict
	}
	source := &publicationSource{draft: d, graph: d.Definition}
	if change.Definition != nil {
		var exists bool
		if err := t.QueryRow(t.ctx, "SELECT EXISTS(SELECT FROM "+workflowVersions+" WHERE key=$1 AND functional_version=$2)", key, change.FromVersion).Scan(&exists); err != nil {
			return nil, err
		}
		if !exists {
			return nil, records.ErrNotFound
		}
		if _, _, err := t.workflowEdit(editor, d, *change.Definition); err != nil {
			return nil, err
		}
		source.graph = *change.Definition
		if d.WorkingVersion == max(d.ActiveVersion, d.PreviousFunctionalVersion) {
			source.draft.WorkingVersion++
		}
	}
	if resumeVersion != 0 {
		pinned, err := t.process(key, resumeVersion)
		if err != nil {
			return nil, err
		}
		source.graph, err = pinned.PublicationDefinition()
		if err != nil {
			return nil, err
		}
		source.bindings = pinned.Children
	}
	if lock && (!active || d.ActiveVersion != source.draft.WorkingVersion) {
		if err := t.checkWorkflowSubscription(key, d.Published, source.graph, active); err != nil {
			return nil, err
		}
	}
	if editor != workflowAdmin {
		// Check this before probing the operator's destination list, even
		// during the first, unlocked publication preflight.
		if active {
			for _, node := range source.graph.ExecutionNodes() {
				if node.DirectHTTP() {
					return nil, records.ErrForbidden
				}
			}
		}
		// Replacing a live hook also removes its binding, even if the new
		// draft does not contain a webhook anymore.
		if d.PublishedWebhook || active && source.graph.Trigger.WebhookKey != "" {
			if err := t.workflowGrant("webhooks", "update"); err != nil {
				return nil, err
			}
		}
		if active && lock {
			plan := workflows.Plan{Definition: source.graph}
			plan.Nodes = source.graph.ExecutionNodes()
			if err := t.canStart(process{Plan: plan}); err != nil {
				return nil, err
			}
		}
	}
	return source, nil
}

func (r *RecordRepository) PublishWorkflow(ctx context.Context, p access.Principal, key string, revision int64, active bool) (workflows.Draft, error) {
	return r.SetWorkflowPublication(ctx, p, key, workflows.Publication{Revision: revision, Active: active})
}

func (r *RecordRepository) ResumeWorkflow(ctx context.Context, p access.Principal, key string, revision, previous int64) (workflows.Draft, error) {
	if previous <= 0 {
		return workflows.Draft{}, records.ErrInvalid
	}
	return r.SetWorkflowPublication(ctx, p, key, workflows.Publication{Revision: revision, Active: true, ResumeVersion: previous})
}

func (r *RecordRepository) SetWorkflowPublication(ctx context.Context, p access.Principal, key string, change workflows.Publication) (workflows.Draft, error) {
	var out workflows.Draft
	revision, resumeVersion, active := change.Revision, change.ResumeVersion, change.Active
	if change.Definition != nil {
		if change.FromVersion < 1 || change.ExpectedPublished == nil || resumeVersion != 0 || !active {
			return out, records.ErrInvalid
		}
		if err := change.Definition.ValidateDraft(); err != nil {
			return out, err
		}
	} else if change.FromVersion != 0 {
		return out, records.ErrInvalid
	}
	if resumeVersion < 0 || resumeVersion != 0 && !active {
		return out, records.ErrInvalid
	}
	// Opening a sealed destination may need its own database connection.
	// Inspect it before locking the draft, then compare the revision again
	// inside publication. Delivery repeats the check for the executing actor.
	if active {
		var source *publicationSource
		err := r.run(ctx, p, func(t *recordTx) error {
			var err error
			source, err = t.workflowPublication(key, change, false)
			return err
		})
		if err != nil {
			return out, err
		}
		for id, n := range source.graph.ExecutionNodes() {
			if n.DirectHTTP() {
				if r.workflowRequests.Send == nil || !r.workflowRequests.Origins.Allows(n.HTTP.Origin, n.HTTP.Origin) {
					return out, &workflows.Issue{Node: id, Input: "http.origin"}
				}
				if n.HTTP.URL.Literal != nil {
					addr, err := n.HTTP.Address(nil, true)
					if err != nil || !r.workflowRequests.Origins.Allows(n.HTTP.Origin, addr) {
						return out, &workflows.Issue{Node: id, Input: "http.url"}
					}
				}
			} else if n.Kind == "http" && (r.workflowHTTP == nil || r.workflowHTTP.CheckDestination(ctx, p, n.Destination) != nil) {
				return out, &workflows.Issue{Node: id, Input: "destination"}
			}
		}
	}
	err := r.runMutation(ctx, p, "", func(t *recordTx) error {
		source, err := t.workflowPublication(key, change, true)
		if err != nil {
			return err
		}
		out = source.draft
		// A historical copy has no intermediate draft write. Reserve a fresh
		// generation under the same lock and roll it back on any validation error.
		if change.Definition != nil {
			out.Definition = source.graph
			revision++
			out.Revision = revision
			if _, err := t.Exec(ctx, "UPDATE "+workflowDrafts+" SET draft=$2,working_version=$3 WHERE key=$1", key, out.Definition, out.WorkingVersion); err != nil {
				return err
			}
		}
		if err := t.workflowIntegrationLabels(&out); err != nil {
			return err
		}
		if !active || out.ActiveVersion != out.WorkingVersion {
			// Field dates are future trigger occurrences. Once a step has
			// started, its timers remain part of the pinned run.
			if err := t.cancelWorkflowDates(key); err != nil {
				return err
			}
		}
		if !active {
			// Deactivation invalidates the old scheduling generation. Existing
			// continuations still join their immutable version.
			if out.Published != 0 {
				out.PreviousFunctionalVersion, out.ActiveVersion = out.ActiveVersion, 0
				out.PreviousVersion, out.PreviousWebhook = out.Published, out.PublishedWebhook
			}
			out.Published = 0
			out.PublishedWebhook = false
			out.PublishedAction = false
			return t.QueryRow(ctx, "UPDATE "+workflowDrafts+" SET active=0,revision=revision+1 WHERE key=$1 RETURNING revision", key).Scan(&out.Revision)
		}
		if out.ActiveVersion == out.WorkingVersion {
			return nil
		}
		d := source.graph
		children := map[string]workflows.Plan{}
		versions := map[string]int64{}
		bind := func(id, child string) error {
			if child == "" {
				return nil
			}
			version := source.bindings[child]
			if resumeVersion != 0 && version <= 0 {
				return &workflows.Issue{Node: id, Input: "process"}
			}
			sub, err := t.process(child, version)
			if errors.Is(err, pgx.ErrNoRows) || child == key {
				return &workflows.Issue{Node: id, Input: "process"}
			}
			if err != nil {
				return err
			}
			versions[child] = sub.Version
			children[child] = sub.Plan
			return nil
		}
		if err := bind("", d.Compensation); err != nil {
			return err
		}
		for id, n := range d.ExecutionNodes() {
			if err := bind(id, n.Process); err != nil {
				return err
			}
			if n.Query != nil {
				if err := t.checkWorkflowQuery(n); err != nil {
					if errors.Is(err, records.ErrInvalid) || errors.Is(err, records.ErrNotFound) {
						return &workflows.Issue{Node: id, Input: "query"}
					}
					return err
				}
			}
			for _, cmd := range n.Commands {
				model := t.pipelines[cmd.Object]
				if cmd.Op == "transition" && (model == nil || !model.HasStage(cmd.To)) {
					return &workflows.Issue{Node: id, Input: "to"}
				}
				if model != nil && (cmd.Op == "update" || cmd.Op == "transition") {
					if _, ok := cmd.Values[model.Selector]; ok && model.Selector != "" {
						return &workflows.Issue{Node: id, Input: "values." + model.Selector}
					}
					if _, ok := cmd.Values[model.Field]; ok {
						return &workflows.Issue{Node: id, Input: "values." + model.Field}
					}
				}
			}
		}
		plan, err := d.Compile(t.cat, children)
		if err != nil {
			return err
		}
		if err := t.checkEventTrigger(d); err != nil {
			return err
		}
		if id := d.Trigger.WebhookKey; id != "" {
			var live bool
			if err := t.QueryRow(ctx, "SELECT EXISTS(SELECT FROM "+recordKeys+" WHERE id=$1 AND revoked_at IS NULL AND scopes @> ARRAY['records:read','records:write'])", id).Scan(&live); err != nil {
				return err
			}
			if !live {
				return &workflows.Issue{Input: "trigger.webhookKey"}
			}
		}
		out.ActiveVersion = out.WorkingVersion
		if resumeVersion != 0 {
			out.ActiveVersion = out.PreviousFunctionalVersion
		}
		out.PreviousFunctionalVersion = 0
		if _, err := t.Exec(ctx, "INSERT INTO "+workflowVersions+"(key,version,definition,bindings,publisher,functional_version) VALUES ($1,$2,$3,$4,$5,$6)", key, revision, plan, versions, p.SubjectID, out.ActiveVersion); err != nil {
			return err
		}
		// Resuming uses a fresh generation and the current publisher, so a
		// previously queued occurrence cannot start again. Reserve the next
		// revision for the draft, which may contain unrelated unfinished edits.
		if resumeVersion != 0 {
			out.Revision++
		}
		if _, err := t.Exec(ctx, "UPDATE "+workflowDrafts+" SET active=$2,revision=$3 WHERE key=$1", key, revision, out.Revision); err != nil {
			return err
		}
		out.PreviousVersion, out.PreviousWebhook = 0, false
		out.Published = revision
		out.PublishedWebhook = d.Trigger.WebhookKey != ""
		out.PublishedAction = d.ActionKey != ""
		if d.Trigger.Scheduled() {
			if resumeVersion != 0 && d.Trigger.StartAt != "" && d.Trigger.IntervalSeconds == 0 {
				due, err := d.Trigger.Next(t.evaluationTime)
				if err != nil || !due.After(t.evaluationTime) {
					return err
				}
			}
			return t.schedule(process{Key: key, Version: revision, Plan: plan, Publisher: p.SubjectID}, t.evaluationTime)
		}
		return nil
	})
	return out, err
}

func (t *recordTx) accessibleProcesses(visible func(process) bool) ([]process, error) {
	write, err := t.readWithWriteScope("")
	if err != nil || !write {
		return nil, err
	}
	rows, err := t.Query(t.ctx, activeProcesses+" ORDER BY v.key")
	if err != nil {
		return nil, err
	}
	defs, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (process, error) { var d process; err := d.scan(row); return d, err })
	if err != nil {
		return nil, err
	}
	var out []process
	for _, d := range defs {
		if !visible(d) {
			continue
		}
		if err := t.canStart(d); err != nil {
			if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
				continue
			}
			return nil, err
		}
		out = append(out, d)
	}
	return out, nil
}

func (d process) visible(p access.Principal, hook bool) bool {
	if hook {
		return p.KeyID != "" && d.Trigger.WebhookKey == p.KeyID
	}
	return actionVisible(p, d.Placements)
}

// Compile without retrieving any records. Recheck predicates and ordering
// whenever the executor changes, including when a stored action is listed.
func (t *recordTx) checkWorkflowQuery(n workflows.Node) error {
	if err := t.allow(n.Object, "read"); err != nil {
		return err
	}
	q := n.Query.Selection(n.Fields)
	plan, err := t.querySelection(n.Object, &q)
	if err != nil {
		return err
	}
	_, err = t.queryOrder(n.Object, q, &plan)
	return err
}

func (t *recordTx) canStart(d process) error {
	defer t.useWorkflowFields()()
	if err := t.allow(d.Object, "read"); err != nil {
		return err
	}
	if err := authorizePrincipal(t.ctx, t.Tx, t.actor, iam.RecordWriteScope); err != nil {
		return err
	}
	for _, n := range d.Nodes {
		if n.DirectHTTP() {
			if err := lockAdministrator(t.ctx, t.Tx, t.actor, records.ErrForbidden); err != nil {
				return err
			}
		}
		if n.Kind == "read" {
			if err := t.allow(n.Object, "read"); err != nil {
				return err
			}
			if n.Query != nil {
				if err := t.checkWorkflowQuery(n); err != nil {
					if errors.Is(err, records.ErrInvalid) {
						return records.ErrForbidden
					}
					return err
				}
			}
			for _, field := range n.Fields {
				if !records.ReadableField(t.cat, t.actor, n.Object, field) || !t.decisions[n.Object].Permits("read", metadata.PotentialScopes, field) {
					return records.ErrForbidden
				}
			}
		}
		for _, cmd := range n.Commands {
			op := cmd.Op
			if op == "transition" || op == "link" || op == "unlink" {
				op = "update"
			}
			if err := t.allow(cmd.Object, op); err != nil {
				return err
			}
			if err := t.allow(cmd.Object, "read"); err != nil {
				return err
			}
			if src := cmd.TaskSource; src != nil {
				if src.CRMObject != "" {
					if err := t.allow(src.CRMObject, "read"); err != nil {
						return err
					}
				}
				for key := range src.Checks() {
					if !records.ReadableField(t.cat, t.actor, "Task", key) || !t.decisions["Task"].PermitsValue("read", metadata.PotentialScopes, key, key+"Id") {
						return records.ErrForbidden
					}
				}
			}
			// A command writes generated attributes such as assigneeId, while
			// record permissions and field editability belong to assignee.
			fields := make([]string, 0, len(cmd.Values))
			for attr := range cmd.Values {
				field, ok := t.cat.RecordInputField(cmd.Object, attr)
				if !ok {
					return records.ErrForbidden
				}
				fields = append(fields, field)
			}
			if cmd.Field != "" {
				fields = append(fields, cmd.Field)
			}
			for _, field := range fields {
				if !records.WritableField(t.cat, t.actor, cmd.Object, field, op == "create") {
					return records.ErrForbidden
				}
			}
			if err := t.checkFields(cmd.Object, t.decisions[cmd.Object], op, metadata.PotentialScopes, fields); err != nil {
				return err
			}
		}
	}
	return nil
}

func (r *RecordRepository) workflowActions(t *recordTx, projectInputs func(workflows.Parameters) workflows.Parameters) ([]workflows.Action, error) {
	rows, err := t.Query(t.ctx, "SELECT a.key,a.process,a.settings FROM "+workflowActions+" a JOIN "+workflowDrafts+" d ON d.key=a.process WHERE d.active<>0")
	if err != nil {
		return nil, err
	}
	named, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (workflows.ManagedAction, error) {
		var a workflows.ManagedAction
		err := row.Scan(&a.Key, &a.Process, &a.Settings)
		return a, err
	})
	if err != nil {
		return nil, err
	}
	byProcess := map[string][]workflows.ManagedAction{}
	replaced := map[string]bool{}
	for _, a := range named {
		if a.Key == a.Process {
			replaced[a.Key] = true
		}
		if actionVisible(t.actor, a.Settings.Placements) {
			byProcess[a.Process] = append(byProcess[a.Process], a)
		}
	}
	defs, err := t.accessibleProcesses(func(d process) bool {
		return !replaced[d.Key] && d.visible(t.actor, false) || len(byProcess[d.Key]) != 0
	})
	if err != nil {
		return nil, err
	}
	out := []workflows.Action{}
	add := func(action workflows.Action, settings workflows.ActionSettings) {
		action.Label, action.Object, action.Scope = settings.Label, settings.Object, settings.Scope
		action.Parameters, action.Placements = settings.Parameters, settings.Placements
		if t.actor.KeyID == "" {
			action.Button = settings.Button
		} else {
			action.Inline, action.Outgoing = false, false
			action.Parameters = projectInputs(action.Parameters)
		}
		out = append(out, action)
	}
	for _, d := range defs {
		if !replaced[d.Key] && d.visible(t.actor, false) {
			add(workflows.Action{Key: d.Key, Version: d.Version, Inline: d.Inline}, workflows.ActionSettings{Label: d.Label, Object: d.Object, Scope: d.Scope, Placements: d.Placements, Button: d.Button, Parameters: d.Parameters})
		}
		for _, a := range byProcess[d.Key] {
			if a.Settings.CheckTarget(d.Definition) == nil {
				add(workflows.Action{Key: a.Key, Version: d.Version, Inline: d.Inline}, launchSettings(t.actor, d.Parameters, a.Settings))
			}
		}
	}
	if err := r.outgoingActions(t, add); err != nil {
		return nil, err
	}
	if err := r.standaloneActions(t, add); err != nil {
		return nil, err
	}
	slices.SortFunc(out, func(a, b workflows.Action) int {
		return cmp.Or(a.Button.Position-b.Button.Position, cmp.Compare(a.Key, b.Key))
	})
	return out, nil
}

// A human-facing field caption may describe internal working practices.
// Integrations receive the original machine-readable parameter contract.
func integrationParameters(in workflows.Parameters) workflows.Parameters {
	out := make(workflows.Parameters, len(in))
	for key, parameter := range in {
		out[key] = workflows.Parameter{Kind: parameter.Kind, Required: parameter.Required}
	}
	return out
}

func (t *recordTx) workflowHooks() ([]string, error) {
	defs, err := t.accessibleProcesses(func(d process) bool { return d.visible(t.actor, true) })
	if err != nil {
		return nil, err
	}
	out := []string{}
	for _, d := range defs {
		out = append(out, d.Key)
	}
	return out, nil
}

func (r *RecordRepository) WorkflowActions(ctx context.Context, p access.Principal) (out []workflows.Action, err error) {
	err = r.run(ctx, p, func(t *recordTx) error {
		var err error
		out, err = r.workflowActions(t, integrationParameters)
		return err
	})
	return
}

func decodeWorkflow(raw []byte, dst any) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	return dec.Decode(dst)
}

type occurrence struct {
	Key     string
	Version int64
	Due     time.Time
}

func (t *recordTx) schedule(d process, after time.Time) error {
	due, err := d.Trigger.Next(after)
	if err != nil {
		return err
	}
	raw, _ := json.Marshal(occurrence{d.Key, d.Version, due})
	_, err = EnqueueJobTx(t.ctx, t.Tx, jobs.Request{Group: workflows.Group, Kind: workflows.ScheduleKind, SubjectID: d.Publisher, Payload: raw, NotBefore: due})
	return err
}
