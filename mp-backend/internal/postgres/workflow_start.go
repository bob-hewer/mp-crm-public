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

func (t *recordTx) queueStep(id, node string, iteration int, due time.Time) error {
	raw, _ := json.Marshal(stepTicket{id, t.actor.KeyID, node, iteration})
	_, err := EnqueueJobTx(t.ctx, t.Tx, jobs.Request{Group: workflows.Group, Kind: workflows.JobKind, SubjectID: t.actor.SubjectID, Payload: raw, NotBefore: due})
	return err
}

type acceptedWorkflow struct {
	action *workflows.ActionSettings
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
	err := t.QueryRow(t.ctx, "SELECT id::text,version,key,fingerprint,action_settings,'' FROM "+workflowRuns+
		" WHERE actor=$1 AND request_key=$2 UNION ALL SELECT id::text,version,'',fingerprint,settings,rule_id::text FROM "+outgoingLaunches+" WHERE actor=$1 AND request_key=$2", t.actor.SubjectID, request).Scan(&a.ID, &a.Version, &a.key, &a.fingerprint, &a.action, &a.outgoingID)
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
		var version int64
		var outgoingID string
		processKey := key
		var settings *workflows.ActionSettings
		if previous.ID != "" && bytes.Equal(previous.fingerprint, fp[:]) {
			processKey, version, settings, outgoingID = previous.key, previous.Version, previous.action, previous.outgoingID
		} else if mode != "webhook" {
			err := t.QueryRow(ctx, "SELECT coalesce(process,''),settings,coalesce(outgoing_id::text,'') FROM "+workflowActions+" WHERE key=$1", key).Scan(&processKey, &settings, &outgoingID)
			if err != nil && !errors.Is(err, pgx.ErrNoRows) {
				return err
			}
		}
		var rule integrations.OutgoingRule
		var d process
		var err error
		if outgoingID != "" {
			if version == 0 {
				rule, _, err = r.loadOutgoing(t, outgoingID, false)
				if err != nil {
					return err
				}
				if !rule.Active || rule.PrimaryDisabled && (rule.Additional == nil || !rule.Additional.Active) || checkOutgoingTarget(rule, *settings) != nil {
					return records.ErrNotFound
				}
				d.Definition = rule.Definition()
				d.Version = rule.Revision
			} else {
				d.Version = version
				d.Object = settings.Object
			}
		} else {
			d, err = t.process(processKey, version)
			if err != nil {
				return err
			}
		}
		params := d.Parameters
		if settings != nil {
			if outgoingID == "" && settings.CheckTarget(d.Definition) != nil {
				return records.ErrNotFound
			}
			// A replay uses the exact input contract captured on acceptance.
			if previous.ID == "" {
				*settings = launchSettings(p, d.Parameters, *settings)
			}
			d.Scope, d.Placements, params = settings.Scope, settings.Placements, settings.Parameters
		}
		if !d.visible(p, mode == "webhook") {
			return records.ErrNotFound
		}
		if outgoingID != "" {
			if err := t.outgoingLaunchAccess(d.Object); err != nil {
				return err
			}
		} else if err := t.canStart(d); err != nil {
			return err
		}
		if previous.ID != "" && !previous.matches(d.Key, fp[:]) {
			return records.ErrReplayKeyConflict
		}
		f := d.InitialFrame()
		if input.InputBindings != nil && (p.KeyID != "" || mode == "webhook") {
			return records.ErrInvalid
		}
		f.Put("context.actor", "uuid", t.actor.SubjectID)
		if d.Scope != "record" && input.ID != "" || d.Scope != "selection" && input.IDs != nil {
			return records.ErrInvalid
		}
		var selection []records.Row
		repo := &RecordRepository{transaction: t}
		switch d.Scope {
		case "record":
			row, err := repo.Get(ctx, p, d.Object, input.ID)
			if err != nil {
				return err
			}
			selection = []records.Row{row}
			f.Put("context.id", "uuid", input.ID)
			f.Put("context.version", "integer", row.Version)
		case "selection":
			if len(input.IDs) == 0 || !validRecordIDs(input.IDs) {
				return records.ErrInvalid
			}
			rows, err := repo.GetMany(ctx, p, d.Object, input.IDs)
			if err != nil {
				return err
			}
			if len(rows) != len(input.IDs) {
				return records.ErrForbidden
			}
			selection = rows
			f.Put("context.ids", "uuid[]", input.IDs)
		}
		if outgoingID != "" && version == 0 && len(rule.HTTP.BodyFields) > 0 {
			for _, row := range selection {
				if err := t.checkOutgoingRecord(records.Ref{Object: d.Object, ID: row.ID}, "action", rule); err != nil {
					return err
				}
			}
		}
		if settings != nil {
			// Declare optional inputs omitted by the action for graph evaluation.
			d.Parameters.DeclareInputs(f)
		}
		if err := params.BindInput(f, input); err != nil {
			return err
		}
		if err := t.checkWorkflowTargets(params, f, "input"); err != nil {
			return err
		}
		if mode == "preview" {
			out = workflows.Receipt{Version: d.Version}
			return nil
		}
		if previous.ID != "" {
			out = previous.Receipt
			return nil
		}
		if outgoingID != "" {
			out, err = t.beginOutgoingAction(rule, *settings, f, selection, request, fp[:])
			return err
		}
		out, err = t.beginProcess(d, f, launch{Action: settings, Cause: mode, Key: request, Fingerprint: fp[:]})
		return err
	})
	return
}
