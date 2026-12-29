package bulk

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"slices"
	"time"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/diagnostics"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/messages"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// SheetJob supplies the already validated pages to the catalog transaction.
// The iterator is consumed synchronously while the private spool remains open.
type SheetJob struct {
	Object    string
	Request   jobs.Request
	PageCount int
	Next      InputPages
}

type SheetPublisher interface {
	Snapshot() *metadata.Catalog
	PreviewObjects(context.Context, string, map[string]json.RawMessage) (*metadata.Catalog, error)
	SubmitSheetImport(context.Context, access.Principal, string, map[string]json.RawMessage, SheetJob) (jobs.Job, error)
}

// A preview is a command plan, not a reservation. The worker revalidates the
// current actor and the record graph, including live links and uniqueness.
type CheckSheetRows func(context.Context, []map[string]any) ([]error, error)
type sheetRepository interface {
	MatchSheetLabels(context.Context, access.Principal, string, []string) (map[string]string, error)
	PrepareSheetImport(context.Context, access.Principal, string, string, *metadata.Catalog, bool) (records.RecordSchema, CheckSheetRows, error)
}
type SheetPreview struct {
	Diagnostic  *diagnostics.Event   `json:"diagnostic,omitempty"`
	Columns     []SheetColumnPreview `json:"columns"`
	Headers     []string             `json:"headers"`
	Sample      [][]string           `json:"sample"`
	Rows        int                  `json:"rows"`
	InvalidRows int                  `json:"invalidRows"`
	Matches     MatchCounts          `json:"matches"`
	Errors      []SheetIssue         `json:"errors"`
	NewFields   []string             `json:"newFields,omitempty"`
	Digest      string               `json:"digest,omitempty"`
}
type SheetIssue struct {
	Row    int            `json:"row"`
	Field  string         `json:"field,omitempty"`
	Code   string         `json:"code"`
	Params map[string]any `json:"params,omitempty"`
}
type MatchCounts struct {
	Matched   int `json:"matched"`
	Missing   int `json:"missing"`
	Ambiguous int `json:"ambiguous"`
}

func (q SheetInput) AddsFields() bool {
	return slices.ContainsFunc(q.Mapping, func(m SheetMapping) bool { return m.NewField != nil })
}

// Merge only explicitly requested fields into the accepted custom document.
// The manager still enforces declaration protection and publication ACLs. A
// repeated apply may see fields already published by its previous attempt.
func (q SheetInput) definitions(ctx context.Context, pub SheetPublisher, preview *SheetPreview) (string, *metadata.Catalog, map[string]json.RawMessage, error) {
	current := pub.Snapshot()
	if current == nil {
		return "", nil, nil, records.ErrUnavailable
	}
	base := current.Digest()
	if !q.AddsFields() {
		return base, current, nil, nil
	}
	name := "definition/objects/" + q.Object + ".json"
	doc := map[string]any{}
	if raw := current.SourceFiles()[name]; raw != nil {
		var err error
		doc, _, _, err = metadata.DecodeSourceFile(name, raw)
		if err != nil {
			return "", nil, nil, err
		}
	}
	fields, _ := doc["fields"].(map[string]any)
	if fields == nil {
		fields = map[string]any{}
		doc["fields"] = fields
	}
	changed := false
	for _, m := range q.Mapping {
		if m.NewField == nil {
			continue
		}
		preview.NewFields = append(preview.NewFields, m.Field)
		if f, _, exists := current.RecordField(q.Object, m.Field); exists {
			var label string
			if q.Digest == "" || f.Type != m.NewField.Type || json.Unmarshal(f.Settings["label"], &label) != nil || label != m.NewField.Label {
				return "", nil, nil, records.ErrConflict
			}
			continue
		}
		fields[m.Field] = map[string]any{"type": m.NewField.Type, "settings": map[string]string{"label": m.NewField.Label}}
		changed = true
	}
	if !changed {
		return base, current, nil, nil
	}
	raw, err := json.Marshal(doc)
	if err != nil {
		return "", nil, nil, err
	}
	changes := map[string]json.RawMessage{q.Object: raw}
	next, err := pub.PreviewObjects(ctx, base, changes)
	return base, next, changes, err
}

type sheetPlan struct {
	input   SheetInput
	db      sheetRepository
	actor   access.Principal
	schema  records.RecordSchema
	zone    *time.Location
	check   CheckSheetRows
	preview *SheetPreview
	spool   *spool
}

func (s *Service) ImportSheet(ctx context.Context, p access.Principal, q SheetInput, key string, src io.Reader, pub SheetPublisher) (SheetPreview, jobs.Job, error) {
	var empty jobs.Job
	report := SheetPreview{Errors: []SheetIssue{}, Sample: [][]string{}}
	applying := q.Digest != ""
	if src == nil || pub == nil || q.BatchSize < 1 || q.BatchSize > records.MaxRequestRecords || applying && (len(q.Digest) != 64 || !records.ValidReplayKey(key) || len(q.Mapping) == 0) {
		return report, empty, jobs.ErrInvalid
	}
	if err := s.authorize(ctx, p, ImportKind, q.Object); err != nil {
		return report, empty, err
	}
	db, ok := s.repo.(sheetRepository)
	if !ok {
		return report, empty, records.ErrUnavailable
	}
	select {
	case s.ingesting <- struct{}{}:
		defer func() { <-s.ingesting }()
	case <-ctx.Done():
		return report, empty, ctx.Err()
	}
	base, candidate, changes, err := q.definitions(ctx, pub, &report)
	if err != nil {
		return report, empty, err
	}
	schema, check, err := db.PrepareSheetImport(ctx, p, q.Object, base, candidate, q.SkipAutomations)
	if err != nil {
		return report, empty, err
	}
	zone, err := time.LoadLocation(q.TimeZone)
	if err != nil {
		return report, empty, jobs.ErrInvalid
	}
	file, err := os.CreateTemp("", "mpcrm-import-*")
	if err != nil {
		return report, empty, err
	}
	if err = os.Remove(file.Name()); err != nil {
		defer os.Remove(file.Name())
	}
	defer file.Close()
	info := streamInput{Input: "sheet", Object: q.Object, Batch: q.BatchSize, Revision: candidate.Digest(), SkipAutomations: q.SkipAutomations}
	buf := spool{out: bufio.NewWriter(file), info: &info, limit: MaxStreamBytes, hash: sha256.New()}
	plan := sheetPlan{input: q, db: db, actor: p, schema: schema, zone: zone, check: check, preview: &report, spool: &buf}
	// Bind the receipt to the exact source, actor, mapping, target revision
	// and resolved values. A renamed or ambiguous target cannot be substituted.
	sourceHash := sha256.New()
	if err = plan.scan(ctx, io.TeeReader(src, sourceHash)); err != nil {
		return report, empty, err
	}
	plan.describeColumns()
	if len(q.Mapping) == 0 || report.InvalidRows != 0 {
		if applying {
			return report, empty, records.ErrConflict
		}
		return report, empty, nil
	}
	if err = buf.flush(); err != nil {
		return report, empty, err
	}
	if err = buf.out.Flush(); err != nil {
		return report, empty, err
	}
	q.Digest = ""
	intent, err := json.Marshal([]any{p.SubjectID, info.Revision, q, sourceHash.Sum(nil), buf.hash.Sum(nil)})
	if err != nil {
		return report, empty, err
	}
	digest := sha256.Sum256(intent)
	report.Digest = hex.EncodeToString(digest[:])
	if !applying {
		return report, empty, nil
	}
	if report.Digest != plan.input.Digest {
		return report, empty, records.ErrConflict
	}
	var publish func(SheetJob) (jobs.Job, error)
	if changes != nil {
		publish = func(job SheetJob) (jobs.Job, error) {
			return pub.SubmitSheetImport(ctx, p, base, changes, job)
		}
	}
	info.Digest = report.Digest
	j, err := s.stageSpool(ctx, p, key, file, info, publish)
	return report, j, err
}

func (plan *sheetPlan) scan(ctx context.Context, input io.Reader) error {
	p := plan.preview
	var rows [][]string
	bytes := 0
	err := readSheet(ctx, input, &plan.input, func(row []string) error {
		if p.Headers == nil {
			p.Headers = row
			for _, m := range plan.input.Mapping {
				if m.Column >= len(row) {
					return jobs.ErrInvalid
				}
				f, ok := plan.schema.Fields[m.Field]
				if !ok || !f.Create {
					return records.ErrForbidden
				}
				if f.Relation == "" && m.Target != "" || f.Relation != "" && (m.Target == "" && len(f.Targets) != 1 || m.Target != "" && !slices.Contains(f.Targets, m.Target)) {
					return jobs.ErrInvalid
				}
			}
			return nil
		}
		if len(p.Sample) < 5 {
			p.Sample = append(p.Sample, row)
		}
		if len(plan.input.Mapping) == 0 {
			p.Rows++
			return nil
		}
		for _, s := range row {
			bytes += len(s) + 1
		}
		rows = append(rows, row)
		if len(rows) >= plan.input.BatchSize || bytes >= MaxBytes {
			if err := plan.page(ctx, rows); err != nil {
				return err
			}
			rows = nil
			bytes = 0
		}
		return nil
	})
	if err == nil && len(rows) > 0 {
		err = plan.page(ctx, rows)
	}
	return err
}

func (plan *sheetPlan) page(ctx context.Context, rows [][]string) error {
	p := plan.preview
	converted := make([]map[string]any, len(rows))
	invalid := make([]bool, len(rows))
	reject := func(i int, field, code string, params map[string]any) {
		if !invalid[i] {
			p.InvalidRows++
			invalid[i] = true
		}
		// Count omitted reasons across pages independently of invalid rows:
		// one row may fail several checks.
		if p.Diagnostic == nil {
			p.Diagnostic = &diagnostics.Event{EventID: records.NewID(), Action: "sheet_preview", Code: "invalid_sheet"}
		}
		if len(p.Errors) >= 20 {
			p.Diagnostic.Truncated = true
			p.Diagnostic.Additional++
			return
		}
		row := p.Rows + i + 2
		p.Errors = append(p.Errors, SheetIssue{Row: row, Field: field, Code: code, Params: params})
		target := messages.TargetRef{Scope: "record", ObjectKey: plan.input.Object, Path: []string{}}
		if field != "" {
			target.Path = append(target.Path, field)
		}
		p.Diagnostic.Reasons = append(p.Diagnostic.Reasons, diagnostics.Reason{
			Row: row, Code: code, Severity: "error", Target: target,
			Message: messages.MessageRef{Key: code, Params: params},
		})
	}
	for i := range converted {
		converted[i] = map[string]any{}
	}
	for _, m := range plan.input.Mapping {
		f := plan.schema.Fields[m.Field]
		if f.Relation != "" {
			if err := plan.resolveLinks(ctx, m, f, rows, converted, reject); err != nil {
				return err
			}
			continue
		}
		for i, row := range rows {
			if value := row[m.Column]; value != "" {
				if code := plan.input.putScalar(converted[i], m.Field, f, value, plan.zone); code != "" {
					reject(i, m.Field, code, nil)
				}
			}
		}
	}
	for i, bad := range invalid {
		if bad {
			converted[i] = nil
		}
	}
	issues, err := plan.check(ctx, converted)
	if err != nil {
		return err
	}
	for i, err := range issues {
		if invalid[i] {
			continue
		}
		if err != nil {
			details := records.ValidationIssues(err)
			if len(details) == 0 {
				if !errors.Is(err, records.ErrInvalid) {
					return err
				}
				reject(i, "", "invalid_value", nil)
			}
			for _, e := range details {
				if _, ok := plan.schema.Fields[e.Field]; !ok {
					return records.ErrForbidden
				}
				reject(i, e.Field, e.Code, e.Params)
			}
			continue
		}
		if err = plan.spool.add(converted[i]); err != nil {
			return err
		}
	}
	p.Rows += len(rows)
	return nil
}
