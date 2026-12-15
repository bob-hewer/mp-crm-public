package main

import "mpcrm/internal/core/document"

func documentEndpoints() []endpoint {
	return []endpoint{{"POST", "/documents/convert", "Convert an editor value without reading or writing records", "200", "DocumentConversionInput"}}
}

// Keep the document itself shared with the public record contract. Only
// this browser adapter exposes an editor conversion operation.
func documentSchemas() map[string]obj {
	input := func(name string, schema obj) obj {
		return obj{"type": "object", "additionalProperties": false, "required": []string{name}, "properties": obj{name: schema}}
	}
	return map[string]obj{
		"DocumentConversionInput": {"oneOf": []any{
			input("document", ref("Document")),
			input("markdown", obj{"type": "string", "maxLength": document.MaxMarkdownBytes, "description": "UTF-8 Markdown. The server limit is measured in bytes."}),
		}},
		"DocumentConversion": {"type": "object", "additionalProperties": false, "required": []string{"document", "markdown", "text", "preview", "issues"}, "properties": obj{
			"document": ref("Document"), "markdown": obj{"type": "string"}, "text": obj{"type": "string"}, "preview": obj{"type": "string", "maxLength": document.PreviewRunes},
			"issues": obj{"type": "array", "items": obj{"type": "string"}, "description": "Conversion warnings. Preserve the original and review changes before saving."},
		}},
	}
}
