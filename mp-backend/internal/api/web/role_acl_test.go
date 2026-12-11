package web

import (
	"encoding/json"
	"testing"
)

func TestRoleEditorAcceptsOnlyCurrentDefinition(t *testing.T) {
	for _, raw := range []string{
		`{"revision":"r","definition":{"objects":{},"admin":{},"files":{},"FormatVersion":1}}`,
		`{"revision":"r","definition":{"objects":{},"admin":{},"files":{},"RevisionVersion":1}}`,
		`{"revision":"r","definition":{"objects":{},"admin":{},"files":{},"$factoryBase":{}}}`,
		`{"revision":"r","$factoryBase":{},"definition":{"objects":{},"admin":{},"files":{}}}`,
		`{"revision":"r","revision":"r","definition":{"objects":{},"admin":{},"files":{}}}`,
		`{"definition":{"objects":{},"admin":{},"files":{}}}`,
	} {
		var r roleDefinitionRequest
		if json.Unmarshal([]byte(raw), &r) == nil {
			t.Errorf("accepted reserved or malformed request: %s", raw)
		}
	}
	var valid roleDefinitionRequest
	if err := json.Unmarshal([]byte(`{"revision":"r","definition":{"objects":{},"admin":{},"files":{}}}`), &valid); err != nil || valid.Revision != "r" {
		t.Fatal(valid, err)
	}
}
