package postgres

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/access"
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
    active bigint NOT NULL DEFAULT 0);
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
	if migrate {
		if _, err := tx.Exec(ctx, `CREATE INDEX IF NOT EXISTS workflow_actor_history ON `+workflowRuns+` (actor,created_at DESC,id DESC) INCLUDE (key,version) WHERE credential=''`); err != nil {
			return err
		}
	}
	_, err := tx.Exec(ctx, `SELECT d.active,v.bindings,r.frame,s.delivery FROM `+workflowDrafts+` d,`+workflowVersions+` v,`+workflowRuns+` r,`+workflowHistory+` s LIMIT 0`)
	return err
}

func (r *RecordRepository) WithWorkflowTransport(http workflows.Transport) *RecordRepository {
	copy := *r
	copy.workflowHTTP = http
	return &copy
}

// A manual action is presented on top of a workflow. Its editor can change
// the launch settings, but only the workflow administrator can inspect or
// modify the graph, automatic triggers, or the published version.
func (t *recordTx) workflowEditor(action string) (admin bool, err error) {
	err = lockAdministrator(t.ctx, t.Tx, t.actor, records.ErrForbidden)
	if !errors.Is(err, records.ErrForbidden) {
		return err == nil, err
	}
	return false, requirePublishedSettings(t.ctx, t.Tx, t.cat, t.actor, "actions", action, records.ErrForbidden)
}

func (t *recordTx) actionObject(object string) (bool, error) {
	if !t.cat.HasRecordObject(object) || !t.cat.ObjectUse(object).Visible {
		return false, nil
	}
	d, err := t.decision(object)
	return d.AllowsObject(object, "read"), err
}

func (t *recordTx) checkManualAction(d workflows.Definition) error {
	trigger := d.Trigger
	if len(d.Placements) == 0 || len(trigger.Events) != 0 || trigger.Pipeline || trigger.Cron != "" ||
		trigger.DateField != "" || trigger.WebhookKey != "" || trigger.Zone != "" {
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

func (r *RecordRepository) WorkflowDrafts(ctx context.Context, p access.Principal, cursor string, limit int) (out workflows.Page[workflows.DraftSummary], err error) {
	if limit < 1 || limit > records.MaxRequestRecords || cursor != "" && !workflows.ValidName(cursor) {
		return out, records.ErrInvalid
	}
	err = r.run(ctx, p, func(t *recordTx) error {
		admin, err := t.workflowEditor("read")
		if err != nil {
			return err
		}
		var objects []string
		if !admin {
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
		rows, err := t.Query(ctx, `SELECT d.key,d.draft->>'label',d.draft->>'object',d.revision,d.active,
			coalesce(v.definition->>'label',''),coalesce(v.definition->>'object',''),
			coalesce((v.definition->'trigger'->>'pipeline')::boolean,false),
			d.draft->>'scope',coalesce(d.draft->'placements','[]'::jsonb),coalesce(d.draft->'button','{}'::jsonb),
			coalesce(v.definition->>'scope','')
			FROM `+workflowDrafts+` d LEFT JOIN `+workflowVersions+` v ON d.key=v.key AND d.active=v.version
			WHERE d.key>$1 AND ($3::boolean OR (d.draft->>'object'=ANY($4::text[])
			 AND jsonb_array_length(d.draft->'placements')>0 AND coalesce(d.draft->'trigger','{}'::jsonb)='{}'::jsonb))
			ORDER BY d.key LIMIT $2`, cursor, limit+1, admin, objects)
		if err != nil {
			return err
		}
		out.Items, err = pgx.CollectRows(rows, pgx.RowToStructByPos[workflows.DraftSummary])
		if !admin {
			for i := range out.Items {
				item := &out.Items[i]
				item.PublishedLabel, item.PublishedObject, item.PublishedScope, item.Pipeline = "", "", "", false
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

func (r *RecordRepository) WorkflowDraft(ctx context.Context, p access.Principal, key string) (workflows.Draft, error) {
	var d workflows.Draft
	err := r.run(ctx, p, func(t *recordTx) error {
		admin, err := t.workflowEditor("read")
		if err != nil {
			return err
		}
		if err := t.QueryRow(ctx, "SELECT revision,active,draft FROM "+workflowDrafts+" WHERE key=$1", key).Scan(&d.Revision, &d.Published, &d.Definition); err != nil {
			return err
		}
		if !admin {
			if err := t.checkManualAction(d.Definition); err != nil {
				return err
			}
			d.Definition = actionSettings(d.Definition)
		}
		return nil
	})
	if err != nil {
		return workflows.Draft{}, err
	}
	return d, err
}

func (r *RecordRepository) SaveWorkflow(ctx context.Context, p access.Principal, key string, d workflows.Draft) (workflows.Draft, error) {
	if err := d.Definition.ValidateDraft(); err != nil {
		return workflows.Draft{}, err
	}
	if !workflows.ValidName(key) || d.Revision < 0 {
		return workflows.Draft{}, records.ErrInvalid
	}
	expected := d.Revision
	err := r.runMutation(ctx, p, "", func(t *recordTx) error {
		action := "update"
		if expected == 0 {
			action = "create"
		}
		admin, err := t.workflowEditor(action)
		if err != nil {
			return err
		}
		def := d.Definition
		if !admin {
			if err := t.checkManualAction(def); err != nil {
				return err
			}
			if len(def.Nodes) != 0 || def.Start != "" || def.SuppressTriggers || def.Compensation != "" {
				return records.ErrForbidden
			}
			if expected > 0 {
				var current workflows.Definition
				err := t.QueryRow(ctx, "SELECT draft FROM "+workflowDrafts+" WHERE key=$1 FOR UPDATE", key).Scan(&current)
				if err != nil {
					return err
				}
				if err := t.checkManualAction(current); err != nil {
					return err
				}
				def.Nodes, def.Start = current.Nodes, current.Start
				def.SuppressTriggers, def.Compensation = current.SuppressTriggers, current.Compensation
			}
		}
		raw, err := json.Marshal(def)
		if err != nil || len(raw) > workflows.MaxBytes {
			return records.ErrInvalid
		}
		var row pgx.Row
		if expected == 0 {
			row = t.QueryRow(ctx, "INSERT INTO "+workflowDrafts+"(key,revision,draft) VALUES($1,1,$2) ON CONFLICT DO NOTHING RETURNING revision,active", key, raw)
		} else {
			row = t.QueryRow(ctx, "UPDATE "+workflowDrafts+" SET revision=revision+1,draft=$2 WHERE key=$1 AND revision=$3 RETURNING revision,active", key, raw, expected)
		}
		err = row.Scan(&d.Revision, &d.Published)
		if errors.Is(err, pgx.ErrNoRows) {
			return records.ErrConflict
		}
		return err
	})
	return d, err
}

type process struct {
	Key     string
	Version int64
	workflows.Definition
	Children  map[string]int64
	Publisher string
}

const activeProcesses = `SELECT v.key,v.version,v.definition,v.bindings,v.publisher::text FROM ` + workflowVersions + ` v JOIN ` + workflowDrafts + ` d ON v.key=d.key AND v.version=d.active`

func (d *process) scan(row pgx.Row) error {
	return row.Scan(&d.Key, &d.Version, &d.Definition, &d.Children, &d.Publisher)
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

func (r *RecordRepository) PublishWorkflow(ctx context.Context, p access.Principal, key string, revision int64, active bool) (workflows.Draft, error) {
	var out workflows.Draft
	// Opening a sealed destination may need its own database connection.
	// Inspect it before locking the draft, then compare the revision again
	// inside publication. Delivery repeats the check for the executing actor.
	if active {
		draft, err := r.WorkflowDraft(ctx, p, key)
		if err != nil {
			return out, err
		}
		if draft.Revision != revision {
			return out, records.ErrConflict
		}
		for id, n := range draft.Definition.Nodes {
			if n.Kind == "http" && (r.workflowHTTP == nil || r.workflowHTTP.CheckDestination(ctx, p, n.Destination) != nil) {
				return out, &workflows.Issue{Node: id, Input: "destination"}
			}
		}
	}
	err := r.runMutation(ctx, p, "", func(t *recordTx) error {
		if err := lockAdministrator(ctx, t.Tx, p, records.ErrForbidden); err != nil {
			return err
		}
		if err := t.QueryRow(ctx, "SELECT revision,active,draft FROM "+workflowDrafts+" WHERE key=$1 FOR UPDATE", key).Scan(&out.Revision, &out.Published, &out.Definition); err != nil {
			return err
		}
		if out.Revision != revision {
			return records.ErrConflict
		}
		if !active || out.Published != revision {
			// Field dates are future trigger occurrences. Once a step has
			// started, its timers remain part of the pinned run.
			if _, err := t.Exec(ctx, "UPDATE "+workflowRuns+" SET status='cancelled',wake_at=NULL WHERE key=$1 AND status='pending' AND cause LIKE 'date:%'", key); err != nil {
				return err
			}
		}
		if !active {
			// Deactivation invalidates the old scheduling generation. Existing
			// continuations still join their immutable version.
			out.Published = 0
			return t.QueryRow(ctx, "UPDATE "+workflowDrafts+" SET active=0,revision=revision+1 WHERE key=$1 RETURNING revision", key).Scan(&out.Revision)
		}
		if out.Published == revision {
			return nil
		}
		d := out.Definition
		children := map[string]workflows.Definition{}
		versions := map[string]int64{}
		bind := func(id, child string) error {
			if child == "" {
				return nil
			}
			sub, err := t.process(child, 0)
			if errors.Is(err, pgx.ErrNoRows) || child == key {
				return &workflows.Issue{Node: id, Input: "process"}
			}
			if err != nil {
				return err
			}
			versions[child] = sub.Version
			children[child] = sub.Definition
			return nil
		}
		if err := bind("", d.Compensation); err != nil {
			return err
		}
		for id, n := range d.Nodes {
			if err := bind(id, n.Process); err != nil {
				return err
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
		if err := d.Validate(t.cat, children); err != nil {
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
		if _, err := t.Exec(ctx, "INSERT INTO "+workflowVersions+"(key,version,definition,bindings,publisher) VALUES ($1,$2,$3,$4,$5)", key, revision, d, versions, p.SubjectID); err != nil {
			return err
		}
		if _, err := t.Exec(ctx, "UPDATE "+workflowDrafts+" SET active=$2 WHERE key=$1", key, revision); err != nil {
			return err
		}
		out.Published = revision
		if d.Trigger.Cron != "" {
			return t.schedule(process{Key: key, Version: revision, Definition: d, Publisher: p.SubjectID}, t.evaluationTime)
		}
		return nil
	})
	return out, err
}

func (t *recordTx) accessibleProcesses(hook bool) ([]process, error) {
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
		if !d.visible(t.actor, hook) {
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
	if p.KeyID != "" {
		return slices.Contains(d.Placements, "api")
	}
	return slices.Contains(d.Placements, "button")
}

func (t *recordTx) canStart(d process) error {
	if err := t.allow(d.Object, "read"); err != nil {
		return err
	}
	if err := authorizePrincipal(t.ctx, t.Tx, t.actor, iam.RecordWriteScope); err != nil {
		return err
	}
	for _, n := range d.Nodes {
		if n.Kind == "read" {
			if err := t.allow(n.Object, "read"); err != nil {
				return err
			}
			for _, field := range n.Fields {
				if !records.ReadableField(t.cat, t.actor, n.Object, field) || !t.decisions[n.Object].Permits("read", metadata.AnyScope, field) {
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
			fields := sortedKeys(cmd.Values)
			if cmd.Field != "" {
				fields = append(fields, cmd.Field)
			}
			for _, field := range fields {
				if !records.WritableField(t.cat, t.actor, cmd.Object, field, op == "create") {
					return records.ErrForbidden
				}
			}
			if err := t.checkFields(cmd.Object, t.decisions[cmd.Object], op, metadata.AnyScope, fields); err != nil {
				return err
			}
		}
	}
	return nil
}

func (t *recordTx) workflowActions() ([]workflows.Action, error) {
	defs, err := t.accessibleProcesses(false)
	if err != nil {
		return nil, err
	}
	out := []workflows.Action{}
	for _, d := range defs {
		action := workflows.Action{Key: d.Key, Object: d.Object, Version: d.Version, Label: d.Label, Scope: d.Scope, Parameters: d.Parameters, Placements: d.Placements}
		if t.actor.KeyID == "" {
			action.Button = d.Button
		} else {
			action.Parameters = integrationParameters(action.Parameters)
		}
		out = append(out, action)
	}
	slices.SortStableFunc(out, func(a, b workflows.Action) int { return a.Button.Position - b.Button.Position })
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
	defs, err := t.accessibleProcesses(true)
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
	err = r.run(ctx, p, func(t *recordTx) error { var err error; out, err = t.workflowActions(); return err })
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
	due, err := jobs.Next(d.Trigger.Cron, d.Trigger.Zone, after)
	if err != nil {
		return err
	}
	raw, _ := json.Marshal(occurrence{d.Key, d.Version, due})
	_, err = EnqueueJobTx(t.ctx, t.Tx, jobs.Request{Group: workflows.Group, Kind: workflows.ScheduleKind, SubjectID: d.Publisher, Payload: raw, NotBefore: due})
	return err
}
