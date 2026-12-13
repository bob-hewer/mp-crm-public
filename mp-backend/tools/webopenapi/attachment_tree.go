package main

import (
	"math"

	"mpcrm/internal/core/records"
)

const attachmentTreePath = "/records/{object}/{id}/attachment-tree"

func attachmentTreeSchemas() map[string]obj {
	object := func(properties obj, required ...string) obj {
		s := obj{"type": "object", "properties": properties, "additionalProperties": false}
		if len(required) > 0 {
			s["required"] = required
		}
		return s
	}
	field := obj{"type": "string", "pattern": "^[a-z][A-Za-z0-9]{0,127}$"}
	objectKey := obj{"type": "string", "pattern": "^[A-Z][A-Za-z0-9]{0,127}$"}
	text := obj{"type": "string"}
	id := ref("RecordId")
	query := object(obj{
		"path":   obj{"type": "array", "maxItems": records.MaxAttachmentDepth, "items": ref("AttachmentTreeHop")},
		"field":  field,
		"limit":  obj{"type": "integer", "minimum": 1, "maximum": records.MaxRequestRecords, "default": records.DefaultPageSize},
		"offset": obj{"type": "integer", "minimum": 0, "maximum": math.MaxInt32, "default": 0},
	})
	query["description"] = "Send {} for the root record's folders. Set field to list files or related records. To open a related record, append its relation field, object and id to path and omit field. Each request checks the entire path."
	folder := object(obj{
		"kind": obj{"enum": []string{"image", "attachments", "relation"}}, "field": field, "label": text,
	}, "kind", "field")
	record := object(obj{
		"kind": obj{"const": "record"}, "object": objectKey, "id": id, "name": text,
	}, "kind", "object", "id")
	file := object(obj{
		"kind": obj{"const": "file"}, "id": id, "name": text, "size": obj{"type": "integer", "minimum": 0, "maximum": records.MaxSafeInteger},
	}, "kind", "id", "name", "size")
	file["description"] = "Use GET /api/web/attachments/{id} to download the file. Size is measured in bytes."
	return map[string]obj{
		"AttachmentTreeQuery": query,
		"AttachmentTreeHop":   object(obj{"field": field, "object": objectKey, "id": id}, "field", "object", "id"),
		"AttachmentTreeItem":  {"oneOf": []any{folder, record, file}},
		"AttachmentTreePage": object(obj{
			"items":      obj{"type": "array", "maxItems": records.MaxRequestRecords, "items": ref("AttachmentTreeItem")},
			"maxDepth":   obj{"const": records.MaxAttachmentDepth},
			"nextOffset": obj{"type": "integer", "minimum": 0, "description": "Pass as offset for the same path and field. Absent on the last page."},
		}, "items", "maxDepth"),
	}
}
