package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"maps"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
	"mpcrm/internal/iam"
)

type continuation struct {
	workflows.Run
	actor                     access.Principal
	createdAt                 time.Time
	d                         process
	frame                     workflows.Frame
	iteration, depth, attempt int
	model                     string
	revision                  *int64
}

func workflowActor(id, key string) access.Principal {
	p := access.Principal{SubjectID: id, KeyID: key}
	if key != "" {
		p.KeyScopes = []string{iam.RecordReadScope, iam.RecordWriteScope}
	}
	return p
}

func (t *recordTx) loadRun(id string, lock bool) (*continuation, error) {
	if !records.ValidID(id) {
		return nil, records.ErrInvalid
	}
	sql := `SELECT key,version,actor::text,credential,status,node,iteration,coalesce(parent::text,''),cause,depth,
 coalesce(task_id::text,''),coalesce(assignee::text,''),wake_at,frame,attempt,acl_revision,model,created_at FROM ` + workflowRuns + " WHERE id=$1"
	if lock {
		sql += " FOR UPDATE"
	}
	s := &continuation{}
	s.ID = id
	var actor, key string
	var raw []byte
	err := t.QueryRow(t.ctx, sql, id).Scan(&s.Process, &s.Version, &actor, &key, &s.Status, &s.Node, &s.iteration, &s.Parent, &s.Cause, &s.depth, &s.TaskID, &s.Assignee, &s.WakeAt, &raw, &s.attempt, &s.revision, &s.model, &s.createdAt)
	if err != nil {
		return nil, err
	}
	if err = decodeWorkflow(raw, &s.frame); err != nil {
		return nil, err
	}
	s.actor = workflowActor(actor, key)
	s.d, err = t.process(s.Process, s.Version)
	if err != nil {
		return nil, err
	}
	s.Object = s.d.Object
	s.RecordID, _ = s.frame["context.id"].Data.(string)
	if s.Assignee != "" {
		s.Form = s.d.Nodes[s.Node].Form
		s.Task = s.d.Nodes[s.Node].Task
		s.Delivery = s.d.Nodes[s.Node].Delivery
		if s.Delivery == "inline" {
			s.Root, _ = s.frame["_root"].Data.(string)
			if s.Root == "" {
				s.Root = s.ID
			}
		}
		if s.d.Nodes[s.Node].Kind == "approval" {
			s.Approval = true
			s.Form = approvalForm(s.Form)
		}
		s.loadTaskMoveForm()
	}
	return s, nil
}

func (s *continuation) remember(t *recordTx, status, child, delivery string) error {
	var sequence int64
	err := t.QueryRow(t.ctx, "INSERT INTO "+workflowHistory+"(run_id,node,iteration,status,child,delivery) VALUES($1,$2,$3,$4,$5,$6) RETURNING seq", s.ID, s.Node, s.iteration, status, child, delivery).Scan(&sequence)
	if err == nil {
		entry := workflows.Entry{Status: status, Node: s.Node}
		entry.Report(s.ID, sequence)
		if event := entry.Diagnostic; event != nil {
			t.afterCommit = append(t.afterCommit, func() { log.Printf("workflow failure: event=%s code=%s", event.EventID, event.Code) })
		}
	}
	return err
}

func (s *continuation) save(t *recordTx) error {
	raw, err := json.Marshal(s.frame)
	if err != nil || len(raw) > workflows.MaxBytes {
		return records.ErrInvalid
	}
	_, err = t.Exec(t.ctx, `UPDATE `+workflowRuns+` SET status=$2,node=$3,iteration=$4,frame=$5,
 task_id=CASE WHEN $2='waiting' AND $6<>'' THEN task_id END,assignee=NULLIF($6,'')::uuid,wake_at=$7,attempt=$8,acl_revision=$9 WHERE id=$1`,
		s.ID, s.Status, s.Node, s.iteration, raw, s.Assignee, s.WakeAt, s.attempt, s.revision)
	return err
}

func (s *continuation) advance(t *recordTx, next string, iteration int) error {
	// A missing edge inside an inline loop returns from the iteration.
	// This path also runs after an answer, a child call or HTTP delivery.
	if next == "" {
		return s.complete(t)
	}
	s.Node, s.iteration, s.Status, s.Assignee, s.WakeAt, s.attempt = next, iteration, "running", "", nil, 0
	if err := s.save(t); err != nil {
		return err
	}
	return t.queueStep(s.ID, s.Node, s.iteration, time.Time{})
}

// A snapshot of read outputs may be consumed only while its permission
// revision remains applicable. Every command also checks its own live grants.
func (s *continuation) authorize(t *recordTx) error {
	if s.actor.SubjectID != t.actor.SubjectID || s.actor.KeyID != t.actor.KeyID {
		return records.ErrForbidden
	}
	if err := t.canStart(s.d); err != nil {
		return err
	}
	if s.frame["context.purged"].Data == true && !t.decisions[s.d.Object].Admin {
		return records.ErrForbidden
	}
	if s.revision != nil {
		rev, err := recordACLRevision(t.ctx, t.Tx)
		if err != nil {
			return err
		}
		if rev != *s.revision || s.model != t.cat.Digest() {
			return records.ErrForbidden
		}
	}
	if id, ok := s.frame["context.id"].Data.(string); ok {
		if err := t.checkAccess(records.Ref{Object: s.d.Object, ID: id}, "read", nil); err != nil {
			return err
		}
	}
	return nil
}

// An HTTP attempt is announced durably before I/O, then acknowledged in a
// separate fenced transaction. A lost reply leaves the same delivery ID.
type workflowDelivery struct {
	id, destination string
	more            bool
	digest          []byte
	payload         workflows.HTTPPayload
	response        workflows.HTTPResponse
}

func (r *RecordRepository) RunWorkflow(ctx context.Context, j jobs.Job) (jobs.Step, error) {
	var ticket stepTicket
	if j.Group != workflows.Group || j.Kind != workflows.JobKind || !records.ValidID(j.SubjectID) || json.Unmarshal(j.Payload, &ticket) != nil || !records.ValidID(ticket.ID) {
		return jobs.Step{}, jobs.ErrPermanent
	}
	p := workflowActor(j.SubjectID, ticket.KeyID)
	var send *workflowDelivery
	var step jobs.Step
	err := r.runMutation(ctx, p, "", func(t *recordTx) error {
		send = nil
		step = jobs.Step{Done: true, Processed: 1}
		if err := LockJobTx(ctx, t.Tx, j); err != nil {
			return err
		}
		s, err := t.loadRun(ticket.ID, true)
		if err != nil {
			return err
		}
		if s.eligible(ticket) {
			if err := s.authorize(t); err != nil {
				return err
			}
			t.workflowDepth, t.workflowCause, t.suppressWorkflows = s.depth+1, s.ID, s.d.SuppressTriggers
			if n := s.d.Nodes[s.Node]; n.Kind == "http" {
				payload, more, err := s.httpPayload(t, n)
				if err != nil {
					return err
				}
				if prior, ok := s.frame[httpBatchDigest].Data.(string); ok && prior != payload.BatchDigest {
					return errHTTPBatchChanged
				}
				if n.DirectHTTP() && !r.workflowRequests.Origins.Allows(payload.Origin, payload.URL) {
					return records.ErrForbidden
				}
				digest, err := t.workflowAddress(n.Destination, payload)
				if err != nil {
					return err
				}
				if digest != nil {
					until, err := r.reserveHTTP(t, digest, payload.Interval)
					if err != nil {
						return err
					}
					if !until.IsZero() {
						if err := s.waitForHTTP(t, until, ""); err != nil {
							return err
						}
						step = jobs.Step{NotBefore: until}
						return FinishJobTx(ctx, t.Tx, j, step)
					}
				}
				if payload.BatchDigest != "" {
					s.frame.Put(httpBatchDigest, "text", payload.BatchDigest)
				}
				send = &workflowDelivery{more: more, id: fmt.Sprintf("%s:%s:%d", s.ID, s.Node, s.iteration), destination: n.Destination, digest: digest, payload: payload}
				s.Status, s.WakeAt = "running", nil
				if err := s.remember(t, "sending", "", send.id); err != nil {
					return err
				}
				return s.save(t)
			}
			if err := s.execute(t); err != nil {
				return err
			}
		}
		return FinishJobTx(ctx, t.Tx, j, step)
	})
	if err == nil && send == nil {
		step.Committed = true
		return step, nil
	}
	if err != nil && !workflowRejection(err) {
		return jobs.Step{}, err
	}
	var outcome error
	if err == nil {
		if send.payload.Origin != "" {
			send.response, outcome = r.workflowRequests.Request(ctx, send.id, send.payload)
		} else if r.workflowHTTP == nil {
			outcome = jobs.ErrPermanent
		} else {
			outcome = r.workflowHTTP.SendWorkflow(ctx, p, send.destination, send.id, send.payload)
			var pause *workflows.HTTPThrottle
			if errors.As(outcome, &pause) && send.digest != nil {
				send.response = workflows.HTTPResponse{Status: http.StatusTooManyRequests, RetryAfter: pause.RetryAfter}
			}
		}
	} else {
		send = nil
		outcome = err
	}
	if err = jobs.BeginAtomicStep(ctx); err != nil {
		return jobs.Step{}, err
	}
	var preparingMove, moveRejected bool
	finish := func(t *recordTx) error {
		preparingMove = false
		step = jobs.Step{Done: true, Processed: 1}
		if err := reserveJobFinish(ctx, t.Tx, j); err != nil {
			return err
		}
		s, err := t.loadRun(ticket.ID, true)
		if err != nil {
			return err
		}
		if send != nil && send.response.Status == http.StatusTooManyRequests {
			until, err := r.pauseHTTP(t, send.digest, send.response)
			if err != nil {
				return err
			}
			if s.eligible(ticket) {
				if err := s.waitForHTTP(t, until, send.id); err != nil {
					return err
				}
				step = jobs.Step{NotBefore: until}
				return finishReservedJobTx(ctx, t.Tx, j, step)
			}
		}
		if s.eligible(ticket) {
			if send == nil && !moveRejected {
				var issue error
				preparingMove, issue = s.requestTaskMoveInput(t, outcome)
				if issue != nil {
					return issue
				}
			}
			if !preparingMove {
				if err := s.outcome(t, send, outcome); err != nil {
					return err
				}
			}
		} else if send != nil && s.Status == "cancelled" {
			// Cancellation cannot recall a request already in flight. Preserve
			// the result without waking the cancelled continuation.
			status := "unknown"
			if send.response.Status == http.StatusTooManyRequests || errors.Is(outcome, jobs.ErrPermanent) {
				status = "failed"
			} else if outcome == nil {
				status = "delivered"
			}
			if err := s.remember(t, status, "", send.id); err != nil {
				return err
			}
		}
		return finishReservedJobTx(ctx, t.Tx, j, step)
	}
	err = r.runMutation(ctx, p, "", finish)
	if preparingMove && workflowRejection(err) {
		// The prompt and any partial task writes rolled back together. Record
		// the rejection on the original continuation under the same job lease.
		outcome, moveRejected = err, true
		err = r.runMutation(ctx, p, "", finish)
	}
	if err != nil {
		return jobs.Step{}, err
	}
	step.Committed = true
	return step, nil
}

func (s *continuation) eligible(a stepTicket) bool {
	return (s.Status == "pending" || s.Status == "running" || s.Status == "waiting" && s.WakeAt != nil) && s.Node == a.Node && s.iteration == a.Iteration
}

func workflowRejection(err error) bool {
	return errors.Is(err, errHTTPBatchChanged) || errors.Is(err, workflows.ErrHTTPRecordTooLarge) ||
		errors.Is(err, records.ErrInvalid) || errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrConflict) || errors.Is(err, records.ErrNotFound) || errors.Is(err, access.ErrInvalidCredential)
}

func (s *continuation) bindHTTPResponse(t *recordTx, response workflows.HTTPResponse) error {
	// Authorization may change during network I/O. Fence a returned value
	// just like a record read, including when a child returns it to a caller.
	if err := s.authorize(t); err != nil {
		return err
	}
	rev, err := recordACLRevision(t.ctx, t.Tx)
	if err != nil {
		return err
	}
	frame := maps.Clone(s.frame)
	response.Bind(frame, s.Node)
	raw, err := json.Marshal(frame)
	if err != nil || len(raw) > workflows.MaxBytes {
		return records.ErrInvalid
	}
	s.frame, s.revision = frame, &rev
	return nil
}

func (s *continuation) outcome(t *recordTx, send *workflowDelivery, err error) error {
	status, delivery := "failed", ""
	if send != nil {
		delivery = send.id
		if err == nil && !send.more && send.payload.Origin != "" {
			err = s.bindHTTPResponse(t, send.response)
			if err != nil {
				if !workflowRejection(err) {
					return err
				}
				// The peer has already responded. Never retry a rejected result.
				err = jobs.ErrPermanent
			}
		}
		if err == nil {
			if err := s.remember(t, "delivered", "", delivery); err != nil {
				return err
			}
			delete(s.frame, httpBatchDigest)
			if send.more {
				return s.advance(t, s.Node, s.iteration+1)
			}
			delete(s.frame, httpPlan)
			return s.advance(t, s.d.Nodes[s.Node].Next, 0)
		}
		if !errors.Is(err, jobs.ErrPermanent) {
			status = "unknown"
			s.attempt++
			if s.attempt < 8 {
				if err := s.remember(t, status, "", delivery); err != nil {
					return err
				}
				if err := s.save(t); err != nil {
					return err
				}
				return t.queueStep(s.ID, s.Node, s.iteration, t.evaluationTime.Add(time.Second<<s.attempt))
			}
		}
	} else if errors.Is(err, records.ErrForbidden) || errors.Is(err, access.ErrInvalidCredential) {
		status = "denied"
	} else if errors.Is(err, records.ErrConflict) {
		status = "conflict"
	} else if errors.Is(err, errHTTPBatchChanged) {
		status = "httpBatchChanged"
	} else if errors.Is(err, workflows.ErrHTTPRecordTooLarge) {
		status = "httpRecordTooLarge"
	} else if errors.Is(err, records.ErrInvalid) {
		status = "invalid"
	} else if errors.Is(err, records.ErrNotFound) {
		status = "unavailable"
	}
	s.Status = "failed"
	if err := s.remember(t, status, "", delivery); err != nil {
		return err
	}
	return s.save(t)
}

func (r *RecordRepository) RunOccurrence(ctx context.Context, j jobs.Job) (jobs.Step, error) {
	var o occurrence
	if j.Kind != workflows.ScheduleKind || j.Group != workflows.Group || json.Unmarshal(j.Payload, &o) != nil || o.Due.IsZero() || !workflows.ValidName(o.Key) {
		return jobs.Step{}, jobs.ErrPermanent
	}
	if err := jobs.BeginAtomicStep(ctx); err != nil {
		return jobs.Step{}, err
	}
	err := r.runMutation(ctx, access.Principal{SubjectID: j.SubjectID}, "", func(t *recordTx) error {
		if err := reserveJobFinish(ctx, t.Tx, j); err != nil {
			return err
		}
		d, err := t.process(o.Key, 0)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if d.Version == o.Version && d.Publisher == j.SubjectID && d.Trigger.Scheduled() {
			f := d.InitialFrame()
			if err := d.Parameters.Bind(f, "input", nil); err != nil {
				return err
			}
			occurrenceID := fmt.Sprintf("%s:%d:%s", o.Key, o.Version, o.Due.UTC().Format(time.RFC3339))
			if _, err := t.beginProcess(d, f, launch{Key: "\x01cron:" + occurrenceID, Cause: "schedule:" + occurrenceID}); err != nil {
				return err
			}
			if d.Trigger.Cron != "" || d.Trigger.IntervalSeconds != 0 {
				if err := t.schedule(d, o.Due); err != nil {
					return err
				}
			}
		}
		return finishReservedJobTx(ctx, t.Tx, j, jobs.Step{Done: true, Processed: 1})
	})
	if err != nil {
		return jobs.Step{}, err
	}
	return jobs.Step{Committed: true, Done: true}, nil
}
