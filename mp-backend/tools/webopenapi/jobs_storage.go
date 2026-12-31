package main

import "mpcrm/internal/core/records"

func browserBatch() obj {
	scheduled := obj{
		"type": "object", "additionalProperties": false,
		"required": []string{"mode", "action", "items", "values", "runAt"},
		"properties": obj{
			"mode": obj{"const": "chunked"}, "action": obj{"const": "update"},
			"items":  obj{"type": "array", "items": ref("VersionedID"), "minItems": 1, "maxItems": 1},
			"values": obj{"$ref": "#/components/schemas/RecordValues", "minProperties": 1},
			"runAt":  obj{"type": "string", "format": "date-time", "description": "First eligible dispatch time for one versioned background update."},
		},
	}
	return obj{"oneOf": []any{ref("BatchCommand"), scheduled}}
}

func recordBatchSize() obj {
	return obj{"type": "integer", "minimum": 1, "maximum": records.MaxRequestRecords, "default": records.DefaultPageSize}
}

// These are the wire projections returned by the browser handlers. The
// scheduler's internal Job and the adapter configuration contain private data.
func jobAndStorageSchemas() map[string]obj {
	stringType := obj{"type": "string"}
	boolean := obj{"type": "boolean"}
	count := obj{"type": "integer", "minimum": 0}
	uuid := obj{"type": "string", "format": "uuid"}
	nullableTime := obj{"type": []string{"string", "null"}, "format": "date-time"}
	purpose := obj{"enum": []string{"files", "backups", "logs"}}
	adapter := obj{"enum": []string{"local", "s3", "webdav", "google_drive", "yandex_disk"}}
	state := obj{"enum": []string{"queued", "running", "succeeded", "failed", "canceled"}}
	dt := obj{"type": "string", "format": "date-time"}
	batch := recordBatchSize()
	object := func(props obj, required ...string) obj {
		return obj{"type": "object", "properties": props, "required": required, "additionalProperties": false}
	}
	config := func(create bool) obj {
		props := obj{"type": adapter, "root": stringType, "options": obj{"type": "object", "writeOnly": true, "additionalProperties": stringType, "description": "Adapter-specific connection settings. Consult the storage adapter guide for required options and credentials."}}
		if create {
			props["name"] = stringType
			return object(props, "name", "type")
		}
		return object(props, "type")
	}
	binding := func(withPurpose bool) obj {
		props := obj{"primaryId": stringType, "replicaId": obj{"type": []string{"string", "null"}}}
		if withPurpose {
			props["purpose"] = purpose
			return object(props, "purpose", "primaryId", "replicaId")
		}
		return object(props, "primaryId", "replicaId")
	}
	folderInput := func(create bool) obj {
		input := func(props obj, required ...string) obj {
			props["parent"] = stringType
			if create {
				props["name"] = stringType
				required = append(required, "name")
			} else {
				props["cursor"] = stringType
			}
			return object(props, required...)
		}
		variants := []obj{input(obj{"draftId": stringType}, "draftId")}
		for _, kind := range []string{"google_drive", "yandex_disk"} {
			opts := object(obj{"service_account_credentials": stringType}, "service_account_credentials")
			if kind == "yandex_disk" {
				opts = object(obj{"access_token": stringType, "user_id": stringType}, "access_token")
			}
			opts["writeOnly"] = true
			variants = append(variants, input(obj{"type": obj{"const": kind}, "options": opts}, "type", "options"))
		}
		return obj{"oneOf": variants}
	}
	summary := func(owner bool) obj {
		props := obj{"id": uuid, "scheduleId": uuid, "queueId": uuid, "group": stringType, "kind": stringType,
			"state": state, "attempts": count, "processed": count, "createdAt": dt, "lastError": stringType, "lastFailureAt": dt, "diagnostic": ref("DiagnosticEvent")}
		if owner {
			props["rowFailure"] = ref("ImportRowFailure")
		} else {
			props["runAt"] = dt
			props["canCancel"] = obj{"const": true, "description": "Owned active job eligible for cancellation by the current browser session."}
		}
		return object(props, "id", "group", "kind", "state", "attempts", "processed", "createdAt")
	}
	return map[string]obj{
		"StorageOAuthProvider": {"type": "string", "enum": []string{"google_drive", "yandex_disk"}},
		"StorageOAuthStart":    object(obj{"type": ref("StorageOAuthProvider"), "connectionId": uuid, "name": stringType}, "type"),
		"StorageOAuthURL":      object(obj{"url": obj{"type": "string", "format": "uri"}}, "url"),
		"StorageOAuthResume":   object(obj{"returnId": stringType}, "returnId"),
		"StorageOAuthReturn":   object(obj{"type": ref("StorageOAuthProvider"), "name": stringType, "connectionId": uuid, "result": obj{"enum": []string{"ready", "cancelled", "failed"}}, "draftId": stringType}, "type", "name", "result"),
		"StorageOAuthSave": {"oneOf": []obj{
			object(obj{"draftId": stringType}, "draftId"),
			object(obj{"draftId": stringType, "name": stringType, "folder": stringType}, "draftId", "name", "folder"),
		}},
		"StorageOAuthCancel": object(obj{"draftId": stringType}, "draftId"),
		"StorageProbe":       object(obj{"id": stringType, "reachable": boolean}, "id", "reachable"),
		"StorageHealth":      object(obj{"id": stringType, "type": adapter, "health": obj{"enum": []string{"healthy", "degraded", "unavailable"}}, "reachable": boolean, "pendingCopies": count}, "id", "type", "health", "reachable", "pendingCopies"),
		"StorageStatus":      object(obj{"purpose": purpose, "primary": ref("StorageHealth"), "replica": obj{"oneOf": []obj{ref("StorageHealth"), {"type": "null"}}}}, "purpose", "primary", "replica"),
		"StorageFolderList":  folderInput(false), "StorageFolderCreate": folderInput(true),
		"StorageFolder":          object(obj{"id": stringType, "name": stringType}, "id", "name"),
		"StorageFolderPage":      object(obj{"readOnly": boolean, "folders": obj{"type": "array", "items": ref("StorageFolder")}, "nextCursor": stringType}, "folders"),
		"StorageConnectionInput": config(true), "StorageCredentials": config(false), "StorageSelection": binding(false), "StorageAssignment": binding(true),
		"StorageConnection": object(obj{"id": stringType, "name": stringType, "type": adapter, "oauth": boolean}, "id", "name", "type"),
		"JobGroupSettings":  object(obj{"cron": stringType, "timezone": stringType, "enabled": boolean}, "cron", "enabled"),
		"JobGroup":          object(obj{"id": stringType, "cron": stringType, "timezone": stringType, "enabled": boolean, "queues": count, "nextRun": nullableTime}, "id", "cron", "timezone", "enabled", "queues", "nextRun"),
		"JobQueue":          object(obj{"id": uuid, "group": stringType, "jobId": uuid}, "id", "group"),
		"JobStatistics":     object(obj{"group": stringType, "queued": count, "running": count, "succeeded": count, "failed": count, "canceled": count, "oldestAgeSeconds": count, "oldestQueuedAt": dt}, "group", "queued", "running", "succeeded", "failed", "canceled", "oldestAgeSeconds"),
		"JobRun":            summary(false),
		"OwnedJobRun":       summary(true),
		"ImportRowFailure": object(obj{
			"additional": count,
			"row":        obj{"type": "integer", "minimum": 1, "description": "One-based data row number across all import pages."},
			"sourceRow":  obj{"type": "integer", "minimum": 2, "description": "Logical worksheet row including the header, when available."},
			"issues":     obj{"type": "array", "maxItems": 16, "items": ref("FieldIssue")},
		}, "row"),
		"JobSchedule":       object(obj{"id": uuid, "group": stringType, "kind": stringType, "subjectId": stringType, "cron": stringType, "timezone": stringType, "enabled": boolean, "nextRun": nullableTime}, "id", "group", "kind", "subjectId", "cron", "timezone", "enabled", "nextRun"),
		"JobScheduleInput":  object(obj{"group": obj{"const": "bulk"}, "kind": obj{"const": "record_export"}, "cron": stringType, "timezone": stringType, "enabled": boolean, "payload": ref("ExportInput")}, "group", "kind", "cron", "enabled", "payload"),
		"JobScheduleTiming": object(obj{"cron": obj{"type": "string", "minLength": 1}, "timezone": stringType, "enabled": boolean}, "cron", "enabled"),
		"ImportInput":       object(obj{"object": stringType, "batchSize": batch, "rows": obj{"type": "array", "minItems": 1, "maxItems": records.MaxRequestRecords, "items": object(obj{"values": obj{"type": "object"}}, "values")}}, "object", "rows"),
		"ExportInput":       object(obj{"object": stringType, "batchSize": batch, "ids": obj{"type": "array", "minItems": 1, "maxItems": records.MaxRequestRecords, "uniqueItems": true, "items": uuid}}, "object"),
		"JobResultPage":     object(obj{"number": obj{"type": []string{"integer", "null"}, "minimum": 1}, "rows": obj{"type": "array", "maxItems": records.MaxRequestRecords, "items": ref("Record")}}, "number", "rows"),
	}
}

func addJobOrStorageSuccess(r endpoint, success obj) {
	var schema string
	var list bool
	switch r.path {
	case "/admin/storage/oauth":
		schema = "StorageOAuthProvider"
		list = true
	case "/admin/storage/oauth/start":
		schema = "StorageOAuthURL"
	case "/admin/storage/oauth/resume":
		schema = "StorageOAuthReturn"
	case "/admin/storage/folders/list":
		schema = "StorageFolderPage"
	case "/admin/storage/folders/create":
		schema = "StorageFolder"
	case "/admin/storage/connections/{id}/status":
		schema = "StorageProbe"
	case "/admin/storage/status":
		schema = "StorageStatus"
		list = true
	case "/admin/storage/connections":
		schema = "StorageConnection"
		list = r.method == "GET"
	case "/admin/storage/assignments":
		schema = "StorageAssignment"
		list = true
	case "/admin/jobs/groups":
		schema = "JobGroup"
		list = true
	case "/admin/jobs/groups/{group}/queues":
		schema = "JobQueue"
	case "/admin/jobs/queues":
		schema = "JobQueue"
		list = true
	case "/admin/jobs/statistics":
		schema = "JobStatistics"
		list = true
	case "/admin/jobs/runs":
		schema = "JobRun"
		list = true
	case "/admin/jobs/schedules", "/admin/jobs/schedules/{id}":
		schema = "JobSchedule"
		list = r.method == "GET"
	case "/jobs/imports/preview":
		schema = "SheetPreview"
	case "/jobs/{id}/file":
		file := obj{"schema": obj{"type": "string", "format": "binary"}}
		success["content"] = obj{"text/csv": file, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": file}
		success["headers"] = obj{"Content-Disposition": obj{"schema": obj{"type": "string"}}}
	case "/jobs/imports", "/jobs/exports", "/jobs/imports/apply", "/jobs/exports/file":
		schema = "OwnedJobRun"
		success["headers"] = obj{"Location": obj{"description": "Path to the owner's run summary", "schema": obj{"type": "string", "format": "uri-reference"}}}
	case "/jobs":
		schema = "OwnedJobRun"
		list = true
	case "/jobs/{id}":
		schema = "OwnedJobRun"
	case "/jobs/{id}/result":
		schema = "JobResultPage"
	}
	if schema != "" && r.status != "204" {
		shape := ref(schema)
		if list {
			shape = obj{"type": "array", "items": shape}
		}
		success["content"] = jsonContent(shape)
	}
}
