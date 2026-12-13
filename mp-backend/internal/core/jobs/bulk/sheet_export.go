package bulk

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"unicode/utf8"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/utils/jsonutil"
)

type SheetColumn struct {
	Field  string `json:"field"`
	Header string `json:"header"`
}

type SheetExport struct {
	Object    string         `json:"object"`
	Format    string         `json:"format"`
	Columns   []SheetColumn  `json:"columns"`
	BatchSize int            `json:"batchSize,omitempty"`
	IDs       []string       `json:"ids,omitempty"`
	Token     string         `json:"token,omitempty"`
	Query     *records.Query `json:"query,omitempty"`
}

func ParseSheetExport(raw []byte) (SheetExport, error) {
	var q SheetExport
	doc, err := jsonutil.ParseObject(raw)
	if err != nil || len(raw) > MaxBytes || !sheetKeys(doc, "object", "format", "columns", "batchSize", "ids", "token", "query") || json.Unmarshal(raw, &q) != nil {
		return q, jobs.ErrInvalid
	}
	if !metadata.ValidObjectKey(q.Object) || q.Format != "csv" && q.Format != "xlsx" || len(q.Columns) < 1 || len(q.Columns) > maxSheetColumns {
		return q, jobs.ErrInvalid
	}
	if doc["batchSize"] == nil {
		q.BatchSize = records.DefaultPageSize
	}
	if q.BatchSize < 1 || q.BatchSize > records.MaxRequestRecords {
		return q, jobs.ErrInvalid
	}
	for i, c := range q.Columns {
		col, _ := doc["columns"].([]any)[i].(map[string]any)
		if !sheetKeys(col, "field", "header") || !metadata.ValidResourceKey(c.Field) || strings.TrimSpace(c.Header) == "" || utf8.RuneCountInString(c.Header) > 255 {
			return q, jobs.ErrInvalid
		}
	}
	if doc["token"] != nil && (!records.ValidID(q.Token) || q.Query != nil || q.IDs != nil) {
		return q, jobs.ErrInvalid
	}
	if query, ok := doc["query"].(map[string]any); ok && (q.IDs != nil || !sheetKeys(query, "filter", "filterText", "search")) {
		return q, jobs.ErrInvalid
	}
	if q.IDs != nil && (len(q.IDs) == 0 || len(q.IDs) > records.MaxRequestRecords) {
		return q, jobs.ErrInvalid
	}
	seen := map[string]bool{}
	for _, id := range q.IDs {
		if !records.ValidID(id) || seen[id] {
			return q, jobs.ErrInvalid
		}
		seen[id] = true
	}
	return q, nil
}

// Snapshot owns a single current read transaction. Each manifest is verified
// against the same snapshot before the download can send any bytes.
type SheetSnapshot struct {
	Export     SheetExport
	Schema     records.RecordSchema
	Repository Repository
	Next       InputPages
	Count      int64
}
type sheetExporter interface {
	StageSheetExport(context.Context, access.Principal, SheetExport, jobs.Request) (jobs.Job, error)
	SheetSelection(context.Context, access.Principal, jobs.Job, string, int) ([]records.VersionedID, bool, error)
	VisitSheetResults(context.Context, access.Principal, string, func(SheetSnapshot) error) error
}

func (q SheetExport) CheckColumns(schema records.RecordSchema) error {
	for _, c := range q.Columns {
		if _, ok := schema.Fields[c.Field]; !ok && c.Field != "id" {
			return records.ErrForbidden
		}
	}
	return nil
}

func (s *Service) SubmitSheetExport(ctx context.Context, p access.Principal, raw json.RawMessage, key string) (jobs.Job, error) {
	q, err := ParseSheetExport(raw)
	if err != nil || key != "" && !records.ValidReplayKey(key) {
		return jobs.Job{}, jobs.ErrInvalid
	}
	if err = s.authorize(ctx, p, ExportKind, q.Object); err != nil {
		return jobs.Job{}, err
	}
	repo, ok := s.repo.(sheetExporter)
	if !ok {
		return jobs.Job{}, records.ErrUnavailable
	}
	req := jobs.Request{Group: Group, Kind: ExportKind, SubjectID: p.SubjectID, Payload: raw, DedupKey: key}
	return repo.StageSheetExport(ctx, p, q, req)
}

// A relation cell represents only the source's visible display labels. In
// particular never fall back to a target UUID if a label was withheld.
func sheetCell(row records.Row, key string, f records.FieldDescription) (string, error) {
	if key == "id" {
		return row.ID, nil
	}
	var value any
	switch {
	case f.Relation != "" && f.Multiple:
		if row.Values[key] == nil {
			return "", nil
		}
		labels := []string{}
		items, _ := row.Values[key].([]any)
		for _, raw := range items {
			item, _ := raw.(map[string]any)
			if name, ok := item["name"].(string); ok {
				labels = append(labels, name)
			}
		}
		value = labels
	case f.Relation != "":
		for _, a := range f.Attributes {
			if a.Role == "name" {
				value = row.Values[a.Key]
			}
		}
	case f.Multiple:
		value = row.Values[key]
	case len(f.Attributes) == 1:
		value = row.Values[f.Attributes[0].Key]
	default:
		item := map[string]any{}
		for _, a := range f.Attributes {
			if v, ok := row.Values[a.Key]; ok {
				item[a.Role] = v
			}
		}
		if len(item) > 0 {
			value = item
		}
	}
	if value == nil {
		return "", nil
	}
	if text, ok := value.(string); ok {
		return text, nil
	}
	raw, err := json.Marshal(value)
	return string(raw), err
}

// WriteSheetExport writes a private spool. A caller must discard it on any
// failure, including errors from the final read-transaction commit.
func (s *Service) WriteSheetExport(ctx context.Context, p access.Principal, id string, dst io.Writer) (string, error) {
	db, ok := s.repo.(sheetExporter)
	if !ok {
		return "", records.ErrUnavailable
	}
	if !records.ValidID(id) || !records.ValidID(p.SubjectID) || p.KeyID != "" || len(p.KeyScopes) != 0 {
		return "", jobs.ErrNotFound
	}
	select {
	case s.ingesting <- struct{}{}:
		defer func() { <-s.ingesting }()
	case <-ctx.Done():
		return "", ctx.Err()
	}
	var format string
	err := db.VisitSheetResults(ctx, p, id, func(snapshot SheetSnapshot) error {
		q := snapshot.Export
		if err := q.CheckColumns(snapshot.Schema); err != nil {
			return err
		}
		scoped := *s
		scoped.repo = snapshot.Repository
		format = q.Format
		return writeSheet(dst, format, func(emit func([]string) error) error {
			cells := make([]string, len(q.Columns))
			for i, c := range q.Columns {
				cells[i] = c.Header
			}
			if err := emit(cells); err != nil {
				return err
			}
			var count int64
			for {
				raw, err := snapshot.Next()
				if errors.Is(err, io.EOF) {
					if count != snapshot.Count {
						return jobs.ErrConflict
					}
					return nil
				}
				if err != nil {
					return err
				}
				rows, err := scoped.Result(ctx, p, raw)
				if err != nil {
					return err
				}
				for _, row := range rows {
					for i, c := range q.Columns {
						cells[i], err = sheetCell(row, c.Field, snapshot.Schema.Fields[c.Field])
						if err != nil {
							return err
						}
					}
					if err = emit(cells); err != nil {
						return err
					}
					count++
				}
			}
		})
	})
	return format, err
}
