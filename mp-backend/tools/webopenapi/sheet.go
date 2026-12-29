package main

import "mpcrm/internal/core/records"

func sheetSchemas() map[string]obj {
	text := obj{"type": "string"}
	flag := obj{"type": "boolean"}
	count := obj{"type": "integer", "minimum": 0}
	uuid := obj{"type": "string", "format": "uuid"}
	digest := obj{"type": "string", "pattern": "^[a-f0-9]{64}$"}
	format := obj{"enum": []string{"csv", "xlsx"}}
	object := func(props obj, required ...string) obj {
		out := obj{"type": "object", "properties": props, "additionalProperties": false}
		if len(required) != 0 {
			out["required"] = required
		}
		return out
	}
	array := func(item obj, limit int) obj { return obj{"type": "array", "items": item, "maxItems": limit} }
	label := obj{"type": "string", "minLength": 1, "maxLength": 255}
	field := object(obj{"type": obj{"enum": []string{"short_text", "long_text", "integer", "duration", "decimal", "boolean", "date", "datetime", "url", "phone", "email", "string_array"}}, "label": label}, "type", "label")
	mapping := object(obj{"column": obj{"type": "integer", "minimum": 0, "maximum": 511}, "field": text, "target": text, "newField": field}, "column", "field")
	options := func(apply bool) obj {
		params := obj{"object": text, "format": format, "legacy": flag, "encoding": obj{"enum": []string{"utf-8", "windows-1251"}}, "delimiter": obj{"enum": []string{";", ",", "\t"}}, "timeZone": obj{"type": "string", "default": "UTC"}, "batchSize": recordBatchSize(), "skipAutomations": flag, "mapping": array(mapping, 512)}
		if apply {
			params["digest"] = digest
			params["mapping"].(obj)["minItems"] = 1
			return object(params, "object", "format", "mapping", "digest")
		}
		return object(params, "object", "format")
	}
	form := func(schema string) obj {
		body := object(obj{"options": obj{"type": "string", "contentMediaType": "application/json", "contentSchema": ref(schema)}, "file": obj{"type": "string", "format": "binary"}}, "options", "file")
		body["description"] = "Send the JSON options as the first text part, then the original CSV/XLSX file. Keep the same bytes and mapping for apply."
		return body
	}
	column := object(obj{"column": count, "suggestedType": text, "targetType": text}, "column", "suggestedType")
	issue := object(obj{"row": obj{"type": "integer", "minimum": 2}, "field": text, "code": text, "params": obj{"type": "object"}}, "row", "code")
	matches := object(obj{"matched": count, "missing": count, "ambiguous": count}, "matched", "missing", "ambiguous")
	columns := array(object(obj{"field": text, "header": label}, "field", "header"), 512)
	columns["minItems"] = 1
	ids := array(uuid, records.MaxRequestRecords)
	ids["minItems"], ids["uniqueItems"] = 1, true
	export := object(obj{"object": text, "format": format, "batchSize": recordBatchSize(), "columns": columns, "ids": ids, "token": uuid, "query": object(obj{"filter": ref("QueryFilter"), "filterText": text, "search": text})}, "object", "format", "columns")
	export["description"] = "Choose one selection by ordered ids, saved token or query. Omit all three to select all readable active records."
	export["not"] = obj{"anyOf": []obj{{"required": []string{"ids", "token"}}, {"required": []string{"ids", "query"}}, {"required": []string{"token", "query"}}}}
	return map[string]obj{
		"SheetPreviewOptions": options(false), "SheetApplyOptions": options(true),
		"SheetPreviewForm": form("SheetPreviewOptions"), "SheetApplyForm": form("SheetApplyOptions"),
		"SheetPreview": object(obj{"diagnostic": ref("DiagnosticEvent"), "columns": array(column, 512), "headers": array(text, 512), "sample": array(array(text, 512), 5), "rows": count, "invalidRows": count, "matches": matches, "errors": array(issue, 20), "newFields": array(text, 512), "digest": digest}, "columns", "headers", "sample", "rows", "invalidRows", "matches", "errors"),
		"SheetExport":  export,
	}
}
