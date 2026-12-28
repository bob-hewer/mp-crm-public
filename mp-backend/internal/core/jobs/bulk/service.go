package bulk

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/records/identity"
)

type Repository interface {
	VisibleImportIssues(context.Context, access.Principal, []records.FieldError) []records.FieldError
	StageBulkImport(context.Context, access.Principal, string, jobs.Request, int, InputPages) (jobs.Job, error)
	BulkImportPage(context.Context, access.Principal, string, jobs.Job, int) (json.RawMessage, error)
	CanBulkRecord(context.Context, access.Principal, string, string) error
	CreateBulkPage(context.Context, access.Principal, string, jobs.Job, []map[string]any, jobs.Step) (jobs.Step, error)
	PublishBulkRoles(context.Context) error
	BulkIDsAfter(context.Context, access.Principal, string, string, int) ([]string, error)
	// ExportRows returns authorized export projections in input order, omitting
	// rows that are missing or unreadable.
	ExportRows(context.Context, access.Principal, string, []string) ([]records.Row, error)
}
type Service struct {
	repo      Repository
	ingesting chan struct{}
}

func New(repo Repository) *Service { return &Service{repo: repo, ingesting: make(chan struct{}, 2)} }

// Authorize checks the live object grant at submission. The worker checks it
// again, and the repository checks all field and row grants during execution.
func (s *Service) Authorize(ctx context.Context, p access.Principal, kind string, raw json.RawMessage) error {
	q, err := parse(kind, raw)
	if err != nil {
		return err
	}
	return s.authorize(ctx, p, kind, q.object)
}
func (s *Service) authorize(ctx context.Context, p access.Principal, kind, object string) error {
	if !identity.Valid(p.SubjectID) || p.KeyID != "" || len(p.KeyScopes) != 0 {
		return records.ErrForbidden
	}
	if s == nil || s.repo == nil {
		return records.ErrUnavailable
	}
	action := "read"
	if kind == ImportKind {
		action = "create"
	}
	return s.repo.CanBulkRecord(ctx, p, object, action)
}

type cursor struct {
	Page                 int    `json:"page,omitempty"`
	Index                int    `json:"index"`
	After                string `json:"after,omitempty"`
	AwaitRolePublication bool   `json:"awaitRolePublication,omitempty"`
}

func start(j jobs.Job, kind string) (request, cursor, access.Principal, error) {
	var ck cursor
	p := access.Principal{SubjectID: j.SubjectID}
	if !identity.Valid(j.ID) || !identity.Valid(p.SubjectID) || j.Kind != kind || j.Group != Group {
		return request{}, ck, p, jobs.ErrPermanent
	}
	payload := j.Payload
	// PostgreSQL jsonb adds insignificant spaces when it returns a document.
	// Keep the submission limit after this storage formatting, too.
	if len(payload) > MaxBytes {
		var compact bytes.Buffer
		if len(payload) > 2*MaxBytes || json.Compact(&compact, payload) != nil {
			return request{}, ck, p, jobs.ErrPermanent
		}
		payload = compact.Bytes()
	}
	// Only the worker reads the larger JSON arrays accepted by earlier versions.
	// Keep the full input so saved checkpoints still address the same rows.
	const maxQueuedRows = 10_000
	q, err := parsePayload(kind, payload, maxQueuedRows)
	if err != nil && kind == ExportKind {
		if selection, e := ParseSheetExport(payload); e == nil {
			q = request{object: selection.Object, batch: selection.BatchSize, sheet: true}
			err = nil
		}
	}
	if err != nil && kind == ImportKind {
		if stream, ok := parseStream(payload); ok {
			q = stream
			err = nil
		}
	}
	if err != nil {
		return q, ck, p, jobs.ErrPermanent
	}
	if len(j.Checkpoint) > 0 && json.Unmarshal(j.Checkpoint, &ck) != nil {
		return q, ck, p, jobs.ErrPermanent
	}
	if (q.stream == nil && ck.Page != 0) || ck.Index < 0 || (ck.After != "" && !identity.Valid(ck.After)) || (kind == ImportKind && ((q.stream == nil && ck.Index > len(q.rows)) || ck.After != "")) || (q.ids != nil && (ck.Index > len(q.ids) || ck.After != "")) || (kind == ExportKind && q.ids == nil && !q.sheet && ck.Index > 0 && ck.After == "") || (q.sheet && (int64(ck.Index) != j.Processed || ck.After != "")) {
		return q, ck, p, jobs.ErrPermanent
	}
	return q, ck, p, nil
}
func classify(err error) error {
	if errors.Is(err, records.ErrInvalid) || errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) || errors.Is(err, access.ErrInvalidCredential) || errors.Is(err, records.ErrReplayKeyConflict) || errors.Is(err, jobs.ErrInvalid) {
		return errors.Join(jobs.ErrPermanent, err)
	}
	return err
}

// RegisterImport keeps retries bounded for ordinary input pages. Only a
// committed page awaiting ACL publication requires mandatory recovery.
func (s *Service) RegisterImport(r *jobs.Registry) {
	r.RegisterCheckpointRecovery(Group, ImportKind, s.Import, NeedsRolePublication)
	// Cancellation discards the input. This system continuation can only
	// publish already committed identities, never process another input page.
	r.RegisterRecovery(Group, PublishRolesKind, func(ctx context.Context, j jobs.Job) (jobs.Step, error) {
		if j.SubjectID != "" || j.ScheduleID != "" {
			return jobs.Step{}, jobs.ErrPermanent
		}
		return jobs.Step{Done: true}, s.repo.PublishBulkRoles(ctx)
	})
}

func NeedsRolePublication(checkpoint json.RawMessage) bool {
	var ck cursor
	return json.Unmarshal(checkpoint, &ck) == nil && ck.AwaitRolePublication
}

func (s *Service) Import(ctx context.Context, j jobs.Job) (jobs.Step, error) {
	q, ck, p, err := start(j, ImportKind)
	if err != nil {
		return jobs.Step{}, err
	}
	if int64(ck.Index) != j.Processed {
		return jobs.Step{}, jobs.ErrPermanent
	}
	if ck.AwaitRolePublication {
		return s.publishCommittedRoles(ctx, q, ck)
	}
	if err = s.authorize(ctx, p, ImportKind, q.object); err != nil {
		return jobs.Step{}, classify(err)
	}
	if q.stream != nil {
		return s.importStream(ctx, p, j, q, ck)
	}
	end := min(len(q.rows), ck.Index+q.batch)
	if end <= ck.Index {
		return jobs.Step{}, jobs.ErrPermanent
	}
	return s.commitImportPage(ctx, p, j, q.object, ck, q.rows[ck.Index:end], end == len(q.rows))
}

// The next cursor is fixed before the transaction starts. A committed page
// owns both its record mutations and the queue transition, including cleanup.
func (s *Service) commitImportPage(ctx context.Context, p access.Principal, j jobs.Job, object string, ck cursor, rows []map[string]any, done bool) (jobs.Step, error) {
	ck.Index += len(rows)
	raw, err := json.Marshal(ck)
	if err != nil {
		return jobs.Step{}, err
	}
	step := jobs.Step{Done: done, Processed: int64(len(rows)), Checkpoint: raw}
	step, err = s.repo.CreateBulkPage(ctx, p, object, j, rows, step)
	if err != nil {
		return jobs.Step{}, classify(err)
	}
	step.Committed = true
	return step, nil
}

// AwaitRolePublication stores the continuation in the same commit as the role
// identities. Processing it cannot replay their input rows after a restart.
func AwaitRolePublication(step jobs.Step) (jobs.Step, error) {
	var ck cursor
	if err := json.Unmarshal(step.Checkpoint, &ck); err != nil || ck.Index < 1 || ck.AwaitRolePublication {
		return jobs.Step{}, jobs.ErrInvalid
	}
	ck.AwaitRolePublication = true
	raw, err := json.Marshal(ck)
	if err != nil {
		return jobs.Step{}, err
	}
	step.Checkpoint, step.Done = raw, false
	return step, nil
}

func (s *Service) publishCommittedRoles(ctx context.Context, q request, ck cursor) (jobs.Step, error) {
	if s == nil || s.repo == nil {
		return jobs.Step{}, records.ErrUnavailable
	}
	if ck.Index < 1 {
		return jobs.Step{}, jobs.ErrPermanent
	}
	done := ck.Index == len(q.rows)
	if q.stream != nil {
		done = ck.Index == q.stream.Rows
		if ck.Page < 1 || ck.Page > q.stream.Pages || ck.Index > q.stream.Rows || done != (ck.Page == q.stream.Pages) {
			return jobs.Step{}, jobs.ErrPermanent
		}
	}
	// The prior page already committed under the owner's grant. Finish its
	// ACL publication even if that grant changes before the continuation.
	if err := s.repo.PublishBulkRoles(ctx); err != nil {
		return jobs.Step{}, err
	}
	ck.AwaitRolePublication = false
	raw, err := json.Marshal(ck)
	return jobs.Step{Done: done, Checkpoint: raw}, err
}

type reference struct {
	ID      string `json:"id"`
	Version int64  `json:"version"`
	Digest  string `json:"sha256"`
}
type resultPage struct {
	Subject string      `json:"subject"`
	Object  string      `json:"object"`
	Rows    []reference `json:"rows"`
}

func fingerprint(row records.Row) (string, int, error) {
	b, err := json.Marshal(row)
	if err != nil {
		return "", 0, err
	}
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:]), len(b), nil
}
func (s *Service) Export(ctx context.Context, j jobs.Job) (jobs.Step, error) {
	q, ck, p, err := start(j, ExportKind)
	if err != nil {
		return jobs.Step{}, err
	}
	if err = s.authorize(ctx, p, ExportKind, q.object); err != nil {
		return jobs.Step{}, classify(err)
	}
	var ids []string
	var exhausted bool
	var selected []records.VersionedID
	if q.sheet {
		repo, ok := s.repo.(sheetExporter)
		if !ok {
			return jobs.Step{}, records.ErrUnavailable
		}
		selected, exhausted, err = repo.SheetSelection(ctx, p, j, q.object, q.batch)
		if err != nil {
			return jobs.Step{}, classify(err)
		}
		if !exhausted && len(selected) == 0 {
			return jobs.Step{}, jobs.ErrPermanent
		}
		for _, ref := range selected {
			ids = append(ids, ref.ID)
		}
	} else if q.ids != nil {
		end := min(len(q.ids), ck.Index+q.batch)
		ids = q.ids[ck.Index:end]
		exhausted = end == len(q.ids)
	} else {
		ids, err = s.repo.BulkIDsAfter(ctx, p, q.object, ck.After, q.batch)
		if err != nil {
			return jobs.Step{}, classify(err)
		}
		exhausted = len(ids) < q.batch
	}
	if len(ids) > q.batch {
		return jobs.Step{}, jobs.ErrPermanent
	}
	var rows []records.Row
	if len(ids) > 0 {
		rows, err = s.repo.ExportRows(ctx, p, q.object, ids)
		if err != nil {
			return jobs.Step{}, classify(err)
		}
	}
	page := resultPage{Object: q.object, Subject: p.SubjectID, Rows: make([]reference, 0, len(ids))}
	bytes := 2 // JSON array delimiters
	for i, id := range ids {
		if i >= len(rows) || rows[i].ID != id {
			return jobs.Step{}, classify(records.ErrNotFound)
		}
		row := rows[i]
		if q.sheet && selected[i].Version != row.Version {
			return jobs.Step{}, errors.Join(jobs.ErrPermanent, records.ErrConflict)
		}
		digest, n, err := fingerprint(row)
		if err != nil {
			return jobs.Step{}, classify(err)
		}
		if n+2 > MaxBytes {
			return jobs.Step{}, jobs.ErrPermanent
		}
		if len(page.Rows) > 0 && bytes+n+1 > MaxBytes {
			break
		}
		if len(page.Rows) > 0 {
			bytes++
		}
		bytes += n
		page.Rows = append(page.Rows, reference{ID: id, Version: row.Version, Digest: digest})
	}
	count := len(page.Rows)
	out := jobs.Step{Done: exhausted && count == len(ids), Processed: int64(count)}
	if count > 0 {
		out.Result, err = json.Marshal(page)
		if err != nil {
			return jobs.Step{}, err
		}
		if q.ids == nil && !q.sheet {
			ck.After = page.Rows[count-1].ID
		}
	}
	ck.Index += count
	out.Checkpoint, err = json.Marshal(ck)
	return out, err
}

// Result returns one bounded page under the caller's current identity. The
// private manifest contains only references and the hash of the authorized
// projection. Changes to values, field visibility or linked display values
// invalidate that page instead of disclosing stale or newly visible fields.
func (s *Service) Result(ctx context.Context, p access.Principal, raw json.RawMessage) ([]records.Row, error) {
	var page resultPage
	if len(raw) > MaxBytes || json.Unmarshal(raw, &page) != nil || !metadata.ValidObjectKey(page.Object) || len(page.Rows) > records.MaxRequestRecords {
		return nil, jobs.ErrInvalid
	}
	if page.Subject != p.SubjectID {
		return nil, records.ErrForbidden
	}
	if err := s.authorize(ctx, p, ExportKind, page.Object); err != nil {
		return nil, err
	}
	if len(page.Rows) == 0 {
		return []records.Row{}, nil
	}
	ids := make([]string, len(page.Rows))
	for i, ref := range page.Rows {
		if !identity.Valid(ref.ID) {
			return nil, jobs.ErrInvalid
		}
		ids[i] = ref.ID
	}
	rows, err := s.repo.ExportRows(ctx, p, page.Object, ids)
	if err != nil {
		return nil, err
	}
	if len(rows) != len(page.Rows) {
		return nil, records.ErrNotFound
	}
	bytes := 2
	for i, ref := range page.Rows {
		row := rows[i]
		if row.ID != ref.ID {
			return nil, records.ErrNotFound
		}
		digest, n, err := fingerprint(row)
		if err != nil {
			return nil, err
		}
		if i > 0 {
			bytes++
		}
		bytes += n
		if bytes > MaxBytes || row.Version != ref.Version || ref.Digest != digest {
			return nil, records.ErrConflict
		}
	}
	return rows, nil
}

func (s *Service) VisibleImportIssues(ctx context.Context, p access.Principal, issues []records.FieldError) []records.FieldError {
	return s.repo.VisibleImportIssues(ctx, p, issues)
}
