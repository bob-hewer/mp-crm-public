// Package bulk implements resumable record imports and exports. All reads and
// mutations use the initiating human account and the normal record repository.
package bulk

import (
	"encoding/json"

	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/records/identity"
	"mpcrm/internal/utils/jsonutil"
)

const (
	Group            = "bulk"
	ImportKind       = "record_import"
	PublishRolesKind = "publish_imported_roles"
	ExportKind       = "record_export"
	MaxBytes         = 1 << 20
)

type request struct {
	sheet  bool
	stream *streamInput
	object string
	batch  int
	rows   []map[string]any
	ids    []string
}

// ValidateRequest checks the strict wire format before a job can be queued.
func ValidateRequest(kind string, raw json.RawMessage) error {
	_, err := parse(kind, raw)
	return err
}
func parse(kind string, raw json.RawMessage) (request, error) {
	return parsePayload(kind, raw, records.MaxRequestRecords)
}

func parsePayload(kind string, raw json.RawMessage, maxRows int) (request, error) {
	var q request
	if len(raw) == 0 || len(raw) > MaxBytes {
		return q, jobs.ErrInvalid
	}
	doc, err := jsonutil.ParseObject(raw)
	if err != nil {
		return q, jobs.ErrInvalid
	}
	q.object, _ = doc["object"].(string)
	if !metadata.ValidObjectKey(q.object) {
		return q, jobs.ErrInvalid
	}
	q.batch = records.DefaultPageSize
	if v, ok := doc["batchSize"]; ok {
		n, ok := v.(json.Number)
		if !ok {
			return q, jobs.ErrInvalid
		}
		count, err := n.Int64()
		if err != nil || count < 1 || count > records.MaxRequestRecords {
			return q, jobs.ErrInvalid
		}
		q.batch = int(count)
	}
	delete(doc, "object")
	delete(doc, "batchSize")
	switch kind {
	case ImportKind:
		rows, ok := doc["rows"].([]any)
		if len(doc) != 1 || !ok || len(rows) == 0 || len(rows) > maxRows {
			return q, jobs.ErrInvalid
		}
		q.rows = make([]map[string]any, 0, len(rows))
		for _, v := range rows {
			row, ok := v.(map[string]any)
			if !ok || len(row) != 1 {
				return q, jobs.ErrInvalid
			}
			values, ok := row["values"].(map[string]any)
			if !ok {
				return q, jobs.ErrInvalid
			}
			q.rows = append(q.rows, values)
		}
	case ExportKind:
		if len(doc) == 0 {
			return q, nil
		}
		ids, ok := doc["ids"].([]any)
		if len(doc) != 1 || !ok || len(ids) == 0 || len(ids) > maxRows {
			return q, jobs.ErrInvalid
		}
		q.ids = make([]string, 0, len(ids))
		seen := map[string]bool{}
		for _, v := range ids {
			id, ok := v.(string)
			if !ok || !identity.Valid(id) || seen[id] {
				return q, jobs.ErrInvalid
			}
			seen[id] = true
			q.ids = append(q.ids, id)
		}
	default:
		return q, jobs.ErrInvalid
	}
	return q, nil
}
