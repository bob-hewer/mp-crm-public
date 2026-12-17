package main

import (
	"math"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/storage"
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
	commentField := obj{"const": storage.CommentField}
	query := object(obj{
		"includeTotal": obj{"type": "boolean", "default": false, "description": "Return the number of distinct readable original files across the graph. Only available on the root folder list."},
		"path":         obj{"type": "array", "maxItems": records.MaxAttachmentDepth, "items": ref("AttachmentTreeHop")},
		"field":        obj{"oneOf": []any{field, commentField}},
		"limit":        obj{"type": "integer", "minimum": 1, "maximum": records.MaxRequestRecords, "default": records.DefaultPageSize},
		"offset":       obj{"type": "integer", "minimum": 0, "maximum": math.MaxInt32, "default": 0},
	})
	query["if"] = obj{"required": []string{"includeTotal"}, "properties": obj{"includeTotal": obj{"const": true}}}
	query["then"] = obj{"not": obj{"required": []string{"field"}}, "properties": obj{"path": obj{"maxItems": 0}}}
	query["description"] = "Send {} for the root record's folders. Set field to list files or related records. To open a related record, append its relation field, object and id to path and omit field. Each request checks the entire path."
	folder := object(obj{
		"kind": obj{"enum": []string{"image", "attachments", "relation"}}, "field": field, "label": text,
	}, "kind", "field")
	comments := object(obj{"kind": obj{"const": "comments"}, "field": commentField}, "kind", "field")
	comments["description"] = "Published comment and reply attachments on this record. Requires read access to its discussion."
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
		"AttachmentTreeItem":  {"oneOf": []any{folder, comments, record, file}},
		"AttachmentTreePage": object(obj{
			"items":      obj{"type": "array", "maxItems": records.MaxRequestRecords, "items": ref("AttachmentTreeItem")},
			"total":      obj{"type": "integer", "minimum": 0, "description": "Distinct reachable originals, independent of pagination. Omitted unless includeTotal was requested."},
			"maxDepth":   obj{"type": "integer", "enum": []int{0, records.MaxAttachmentDepth}},
			"nextOffset": obj{"type": "integer", "minimum": 0, "description": "Pass as offset for the same path and field. Absent on the last page."},
		}, "items", "maxDepth"),
	}
}
