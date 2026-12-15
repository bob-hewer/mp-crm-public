package workflows_test

import (
	"encoding/json"
	"errors"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
	"mpcrm/resources"
)

func TestPublicationRejectsAmbiguousAndUnboundedGraphs(t *testing.T) {
	c, err := metadata.Load(resources.Factory(), fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"qty":{"type":"integer"}}}`)}})
	if err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct{ name, graph string }{
		{"cycle", `{"start":{"kind":"wait","seconds":1,"next":"start"}}`},
		{"dead step", `{"start":{"kind":"end"},"unused":{"kind":"end"}}`},
		{"missing branch", `{"start":{"kind":"condition","test":{"literal":true},"next":"end"},"end":{"kind":"end"}}`},
		{"foreign binding", `{"start":{"kind":"command","commands":[{"op":"create","object":"Note","values":{"name":{"ref":"missing.name"}}}]}}`},
		{"unknown field", `{"start":{"kind":"command","commands":[{"op":"create","object":"Note","values":{"mistake":{"literal":4}}}]}}`},
		{"mistyped literal", `{"start":{"kind":"command","commands":[{"op":"create","object":"Note","values":{"qty":{"literal":"bad"}}}]}}`},
		{"external atomic operation", `{"start":{"kind":"compound-command","commands":[{"op":"http","object":"Note"}],"next":"end"},"end":{"kind":"end"}}`},
		{"unbounded loop", `{"start":{"kind":"foreach","process":"child","items":{"ref":"input.items"},"limit":201,"next":"end"},"end":{"kind":"end"}}`},
		{"branch only", `{"start":{"kind":"condition","test":{"literal":true},"next":"add","else":"review"},"add":{"kind":"command","commands":[{"op":"create","object":"Note"}],"next":"review"},"review":{"kind":"approval","assignee":{"ref":"add.id"},"next":"end","else":"end"},"end":{"kind":"end"}}`},
	} {
		t.Run(test.name, func(t *testing.T) {
			d := workflows.Definition{Label: "Test", Object: "Note", Scope: "object", Parameters: workflows.Parameters{"items": {Kind: "integer[]"}}, Start: "start"}
			if err := json.Unmarshal([]byte(test.graph), &d.Nodes); err != nil {
				t.Fatal(err)
			}
			err := d.Validate(c, map[string]workflows.Definition{"child": {Scope: "object"}})
			var issue *workflows.Issue
			if !errors.As(err, &issue) || !errors.Is(err, records.ErrInvalid) || issue.Input == "" {
				t.Fatal("missing validation error", err)
			}
		})
	}
}
