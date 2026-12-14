package postgres

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

const BatchJobKind = "record_batch"

type batchPayload struct {
	Object  string               `json:"object"`
	KeyID   string               `json:"keyId"`
	Digest  string               `json:"digest"`
	Total   int64                `json:"total"`
	Command records.BatchCommand `json:"command"`
}

func (t *recordTx) queueBatch(object string, b records.BatchCommand, result *records.BatchResult) error {
	raw, err := json.Marshal(batchPayload{object, t.actor.KeyID, t.cat.Digest(), result.Total, b})
	if err != nil || len(raw) > maxJobJSON {
		return records.ErrInvalid
	}
	job, err := EnqueueJobTx(t.ctx, t.Tx, jobs.Request{
		Group: bulk.Group, Kind: BatchJobKind, SubjectID: t.actor.SubjectID, Payload: raw, NotBefore: b.RunAt,
	})
	if err != nil {
		return err
	}
	if b.Token != "" {
		if _, err = t.Exec(t.ctx, "UPDATE "+recordSelections+" SET job_id=$1 WHERE id=$2", job.ID, b.Token); err != nil {
			return err
		}
	}
	result.JobID = job.ID
	result.State = job.State
	return nil
}

// Re-authorize the original subject and credential on every page. Only the
// key identifier is stored, never a secret or a past authorization decision.
func (r *RecordRepository) RunRecordBatch(ctx context.Context, j jobs.Job) (jobs.Step, error) {
	var data batchPayload
	decoder := json.NewDecoder(bytes.NewReader(j.Payload))
	decoder.UseNumber()
	if j.Kind != BatchJobKind || j.Group != bulk.Group || !records.ValidID(j.SubjectID) || decoder.Decode(&data) != nil ||
		!metadata.ValidObjectKey(data.Object) || data.Command.ValidateQueued() != nil ||
		data.Total < 1 || data.Total > records.SelectionLimit || j.Processed < 0 || j.Processed >= data.Total ||
		data.Command.Token == "" && data.Total != int64(len(data.Command.Items)) {
		return jobs.Step{}, jobs.ErrPermanent
	}
	p := access.Principal{SubjectID: j.SubjectID, KeyID: data.KeyID}
	if p.KeyID != "" {
		p.KeyScopes = []string{iam.RecordReadScope, iam.RecordWriteScope}
	}
	end := min(j.Processed+records.MaxRequestRecords, data.Total)
	step := jobs.Step{Done: end == data.Total, Processed: end - j.Processed}
	if err := jobs.BeginAtomicStep(ctx); err != nil {
		return jobs.Step{}, err
	}
	err := r.runMutation(ctx, p, data.Object, func(t *recordTx) error {
		if err := reserveJobFinish(ctx, t.Tx, j); err != nil {
			return err
		}
		if data.Digest != t.cat.Digest() {
			return records.ErrConflict
		}
		if err := t.authorizeBatch(data.Object, data.Command); err != nil {
			return err
		}
		if err := t.applyPage(data.Object, data.Command, j.ID, j.Processed, end); err != nil {
			return err
		}
		return finishReservedJobTx(ctx, t.Tx, j, step)
	})
	if err != nil {
		if errors.Is(err, records.ErrConflict) || errors.Is(err, records.ErrInvalid) || errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) || errors.Is(err, access.ErrInvalidCredential) {
			err = errors.Join(jobs.ErrPermanent, err)
		}
		return jobs.Step{}, err
	}
	step.Committed = true
	return step, nil
}

func (r *RecordRepository) BatchStatus(ctx context.Context, p access.Principal, object, id string) (records.BatchResult, error) {
	var out records.BatchResult
	if !records.ValidID(id) {
		return out, records.ErrInvalid
	}
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.allow(object, "read"); err != nil {
			return err
		}
		out.Mode = "chunked"
		out.JobID = id
		return t.QueryRow(ctx, `SELECT payload->'command'->>'action', (payload->>'total')::bigint, `+visibleJobState+`,processed,last_error
 FROM mpcrm_jobs.jobs WHERE id=$1 AND subject_id=$2 AND kind=$3 AND group_id=$4 AND payload->>'object'=$5 AND payload->>'keyId'=$6`,
			id, p.SubjectID, BatchJobKind, bulk.Group, object, p.KeyID).Scan(&out.Action, &out.Total, &out.State, &out.Processed, &out.Failure)
	})
	if err != nil {
		return records.BatchResult{}, err
	}
	return out, nil
}

// Keep just the summary needed for status. Terminal jobs no longer need
// the selected IDs, requested edits or a reference to their selection.
func discardBatch(ctx context.Context, tx pgx.Tx, id string) error {
	_, err := tx.Exec(ctx, `WITH done AS (
 UPDATE mpcrm_jobs.jobs SET payload=json_build_object('object',payload->'object','keyId',payload->'keyId',
 'total',payload->'total','command',json_build_object('action',payload->'command'->'action'))
 WHERE id=$1 AND kind=$2 AND state IN ('succeeded','failed','canceled') RETURNING id)
 DELETE FROM `+recordSelections+` s USING done WHERE s.job_id=done.id`, id, BatchJobKind)
	return err
}
