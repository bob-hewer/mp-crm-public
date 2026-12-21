package postgres

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

type launch struct {
	Action             *workflows.ActionSettings
	Revision           *int64
	Parent, Cause, Key string
	Depth              int
	Fingerprint        []byte
	Due                time.Time
}

type stepTicket struct {
	ID, KeyID, Node string
	Iteration       int
}

func (r *RecordRepository) WithWorkflowWake(wake func()) *RecordRepository {
	next := *r
	next.workflowWake = wake
	return &next
}

func (t *recordTx) queueStep(id, node string, iteration int, due time.Time) error {
	raw, _ := json.Marshal(stepTicket{id, t.actor.KeyID, node, iteration})
	_, err := EnqueueJobTx(t.ctx, t.Tx, jobs.Request{Group: workflows.Group, Kind: workflows.JobKind, SubjectID: t.actor.SubjectID, Payload: raw, NotBefore: due})
	// All immediate steps in this transaction become visible together.
	if err == nil && due.IsZero() && t.workflowWake != nil {
		t.afterCommit = append(t.afterCommit, t.workflowWake)
		t.workflowWake = nil
	}
	return err
}

type acceptedWorkflow struct {
	dispatch *acceptedAction
	action   *workflows.ActionSettings
	workflows.Receipt
	outgoingID  string
	key         string
	fingerprint []byte
}

func (a acceptedWorkflow) matches(key string, fingerprint []byte) bool {
	return a.key == key && bytes.Equal(a.fingerprint, fingerprint)
}

func (t *recordTx) workflowReceipt(request string) (acceptedWorkflow, error) {
	var a acceptedWorkflow
	err := t.QueryRow(t.ctx, "SELECT id::text,version,key,fingerprint,action_settings,'',action_settings->'dispatch' FROM "+workflowRuns+
		" WHERE actor=$1 AND request_key=$2 UNION ALL SELECT id::text,version,'',fingerprint,settings,rule_id::text,settings->'dispatch' FROM "+outgoingLaunches+" WHERE actor=$1 AND request_key=$2", t.actor.SubjectID, request).Scan(&a.ID, &a.Version, &a.key, &a.fingerprint, &a.action, &a.outgoingID, &a.dispatch)
	return a, err
}

func (t *recordTx) beginProcess(d process, f workflows.Frame, in launch) (workflows.Receipt, error) {
	var receipt workflows.Receipt
	if in.Depth >= workflows.MaxDepth {
		return receipt, records.ErrConflict
	}
	f.Put("context.actor", "uuid", t.actor.SubjectID)
	// An event or pipeline hook can start without fetching the record. Pin
	// its version here, never when a worker resumes after a human answer.
	if record, ok := f["context.id"].Data.(string); ok && f["context.version"].Data == nil {
		var version int64
		if err := t.QueryRow(t.ctx, "SELECT version FROM "+lifecycle+" WHERE id=$1", record).Scan(&version); err != nil {
			return receipt, err
		}
		f.Put("context.version", "integer", version)
	}
	raw, err := json.Marshal(f)
	if err != nil || len(raw) > workflows.MaxBytes {
		return receipt, records.ErrInvalid
	}
	id := records.NewID()
	tag, err := t.Exec(t.ctx, `INSERT INTO `+workflowRuns+`
 (id,key,version,actor,credential,request_key,fingerprint,status,node,parent,cause,depth,frame,model,wake_at,acl_revision,action_settings)
 VALUES($1,$2,$3,$4,$5,NULLIF($6,''),$7,'pending',$8,NULLIF($9,'')::uuid,$10,$11,$12,$13,$14,$15,$16)
 ON CONFLICT(actor,request_key) DO NOTHING`, id, d.Key, d.Version, t.actor.SubjectID, t.actor.KeyID, in.Key, in.Fingerprint, d.Start, in.Parent, in.Cause, in.Depth, raw, t.cat.Digest(), requestedStart(in.Due), in.Revision, in.Action)
	if err != nil {
		return receipt, err
	}
	if tag.RowsAffected() == 0 {
		previous, err := t.workflowReceipt(in.Key)
		if err != nil {
			return receipt, err
		}
		if !previous.matches(d.Key, in.Fingerprint) {
			return workflows.Receipt{}, records.ErrReplayKeyConflict
		}
		return previous.Receipt, nil
	}
	if err := t.queueStep(id, d.Start, 0, in.Due); err != nil {
		return receipt, err
	}
	return workflows.Receipt{ID: id, Version: d.Version}, nil
}

func (t *recordTx) requestPipelineWorkflow(key string, ref records.Ref, from, to string) error {
	if t.suppressWorkflows || t.workflowDepth >= workflows.MaxDepth {
		return nil
	}
	d, err := t.process(key, 0)
	if errors.Is(err, pgx.ErrNoRows) || err == nil && (!d.Trigger.Pipeline || d.Object != ref.Object) {
		return records.ErrConflict
	}
	if err != nil {
		return err
	}
	f := d.InitialFrame()
	if err := d.Parameters.Bind(f, "input", nil); err != nil {
		return err
	}
	f.Put("context.id", "uuid", ref.ID)
	f.Put("context.from", "text", from)
	f.Put("context.to", "text", to)
	if _, err = t.beginProcess(d, f, launch{Cause: "pipeline:" + t.workflowCause, Depth: t.workflowDepth}); err != nil {
		return err
	}
	// The transition is also a record update. Keep the hook's from/to
	// context when a second condition matches the same journal entry.
	change := t.trackChange(ref)
	change.pipelineStarts = append(change.pipelineStarts, key)
	return nil
}

func (r *RecordRepository) StartWorkflow(ctx context.Context, p access.Principal, key, mode string, input workflows.Input, request string) (out workflows.Receipt, err error) {
	if mode != "run" && mode != "preview" && mode != "webhook" || mode != "preview" && !records.ValidReplayKey(request) {
		return out, records.ErrInvalid
	}
	raw, err := json.Marshal([]any{key, mode, input})
	if err != nil || len(raw) > workflows.MaxBytes {
		return out, records.ErrInvalid
	}
	fp := sha256.Sum256(raw)
	err = r.runMutation(ctx, p, "", func(t *recordTx) error {
		// A receipt belongs to the accepted version, even if its placement or
		// input schema later changes. Check live access against that version.
		var previous acceptedWorkflow
		if mode != "preview" {
			var lookupErr error
			previous, lookupErr = t.workflowReceipt(request)
			if lookupErr != nil && !errors.Is(lookupErr, pgx.ErrNoRows) {
				return lookupErr
			}
		}
		call := workflowRequest{input: input, mode: mode, key: request, fingerprint: fp[:]}
		var target actionSubscriber
		var settings *workflows.ActionSettings
		var version int64
		if previous.ID != "" && bytes.Equal(previous.fingerprint, fp[:]) {
			if previous.dispatch != nil {
				return r.replaySubscribers(t, previous, &call, &out)
			}
			target.process, target.outgoingID = previous.key, previous.outgoingID
			version, settings = previous.Version, previous.action
		} else {
			target.process = key
			if mode != "webhook" {
				var revision int64
				err := t.QueryRow(ctx, "SELECT coalesce(process,''),settings,coalesce(outgoing_id::text,''),revision FROM "+workflowActions+" WHERE key=$1", key).Scan(&target.process, &settings, &target.outgoingID, &revision)
				if err != nil && !errors.Is(err, pgx.ErrNoRows) {
					return err
				}
				if err == nil && target.process == "" && target.outgoingID == "" {
					if previous.ID != "" {
						return records.ErrReplayKeyConflict
					}
					return r.dispatchAction(t, key, revision, *settings, &call, &out)
				}
			}
		}
		dst, err := r.launchDestination(t, target, version, settings, false, mode == "webhook")
		if err != nil {
			return err
		}
		if previous.ID != "" && !previous.matches(dst.graph.Key, fp[:]) {
			return records.ErrReplayKeyConflict
		}
		out = previous.Receipt
		return call.execute(t, dst, request, &out)
	})
	return
}

type workflowDestination struct {
	graph     process
	rule      integrations.OutgoingRule
	publisher string
	settings  *workflows.ActionSettings
}

// Resolve the same compatible and authorized destination for discovery,
// preview and launch. A pinned version is only used to replay a receipt.
func (r *RecordRepository) launchDestination(t *recordTx, target actionSubscriber, version int64, settings *workflows.ActionSettings, subscribed, webhook bool) (dst workflowDestination, err error) {
	d := &dst.graph
	if target.outgoingID != "" {
		if version == 0 {
			var pub outgoingPublication
			dst.rule, pub, err = r.loadOutgoing(t, target.outgoingID, false)
			if err != nil {
				return dst, err
			}
			rule := dst.rule
			if !rule.Active || rule.PrimaryDisabled && (rule.Additional == nil || !rule.Additional.Active) {
				return dst, records.ErrNotFound
			}
			if subscribed {
				err = checkOutgoingSubscriber(*settings, rule)
			} else {
				err = checkOutgoingTarget(rule, *settings)
			}
			if err != nil {
				return dst, records.ErrNotFound
			}
			d.Definition = rule.Definition()
			d.Version = rule.Revision
			dst.publisher = pub.actor
		} else {
			d.Version = version
			d.Object = settings.Object
		}
	} else {
		*d, err = t.process(target.process, version)
		if err != nil {
			return dst, err
		}
		if settings != nil {
			if subscribed {
				err = checkWorkflowSubscriber(*settings, d.Definition)
			} else {
				err = settings.CheckTarget(d.Definition)
			}
			if err != nil {
				return dst, records.ErrNotFound
			}
		}
	}
	if settings != nil {
		// Only legacy named commands inherit a published browser form.
		if version == 0 && !subscribed {
			*settings = launchSettings(t.actor, d.Parameters, *settings)
		}
		d.Scope, d.Placements = settings.Scope, settings.Placements
		dst.settings = settings
	}
	if !d.visible(t.actor, webhook) {
		return dst, records.ErrNotFound
	}
	if target.outgoingID != "" {
		return dst, t.outgoingLaunchAccess(d.Object)
	}
	return dst, t.canStart(*d)
}

type workflowRequest struct {
	input       workflows.Input
	mode, key   string
	fingerprint []byte
	selection   []records.Row
}

func (call *workflowRequest) execute(t *recordTx, dst workflowDestination, request string, out *workflows.Receipt) error {
	d, settings, input := dst.graph, dst.settings, call.input
	f := d.InitialFrame()
	if input.InputBindings != nil && (t.actor.KeyID != "" || call.mode == "webhook") {
		return records.ErrInvalid
	}
	f.Put("context.actor", "uuid", t.actor.SubjectID)
	if d.Scope != "record" && input.ID != "" || d.Scope != "selection" && input.IDs != nil {
		return records.ErrInvalid
	}
	// All subscribers see the same selected records, read and authorized once.
	repo := &RecordRepository{transaction: t}
	switch d.Scope {
	case "record":
		if call.selection == nil {
			row, err := repo.Get(t.ctx, t.actor, d.Object, input.ID)
			if err != nil {
				return err
			}
			call.selection = []records.Row{row}
		}
		f.Put("context.id", "uuid", input.ID)
		f.Put("context.version", "integer", call.selection[0].Version)
	case "selection":
		if call.selection == nil {
			if len(input.IDs) == 0 || !validRecordIDs(input.IDs) {
				return records.ErrInvalid
			}
			rows, err := repo.GetMany(t.ctx, t.actor, d.Object, input.IDs)
			if err != nil {
				return err
			}
			if len(rows) != len(input.IDs) {
				return records.ErrForbidden
			}
			call.selection = rows
		}
		f.Put("context.ids", "uuid[]", input.IDs)
	}
	var ends []int
	var err error
	if dst.rule.ID != "" && len(call.selection) > 0 {
		ends, err = t.outgoingActionBatches(dst.rule, dst.publisher, call.selection)
		if err != nil {
			return err
		}
	}
	params := d.Parameters
	if settings != nil {
		// Declare optional inputs omitted by the action for graph evaluation.
		d.Parameters.DeclareInputs(f)
		params = settings.Parameters
	}
	if err := params.BindInput(f, input); err != nil {
		return err
	}
	if err := t.checkWorkflowTargets(params, f, "input"); err != nil {
		return err
	}
	if call.mode == "preview" {
		*out = workflows.Receipt{Version: d.Version}
		return nil
	}
	if out.ID != "" {
		return nil
	}
	if dst.rule.ID != "" {
		*out, err = t.beginOutgoingAction(dst.rule, *settings, f, call.selection, ends, request, call.fingerprint)
		return err
	}
	*out, err = t.beginProcess(d, f, launch{Action: settings, Cause: call.mode, Key: request, Fingerprint: call.fingerprint})
	return err
}
