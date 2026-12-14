package workflows

import (
	"encoding/json"
	"errors"
	"testing"
)

func TestWorkflowDraftShape(t *testing.T) {
	// Empty editors, incomplete actions and unresolved targets are valid drafts.
	for _, raw := range []string{
		`{"nodes":{}}`,
		`{"nodes":{"stage":{"kind":"command","next":"missing"}}}`,
		`{"scope":"selection","nodes":{"stage":{"kind":"condition","test":{"ref":"missing.value"}}}}`,
		`{"nodes":{"stage":{"kind":"command","commands":[{"op":"create","object":"Pending","values":{"title":{"literal":null}}}]}}}`,
		`{"button":{"label":"Review","icon":"bolt","color":"green","variant":"solid","iconOnly":true,"position":-100},"nodes":{"stage":{"kind":"approval","task":{"title":"Sign","description":"Check the invoice","approve":"Accept","reject":"Return"}}}}`,
		`{"nodes":{"stage":{"kind":"form","task":{"title":"Report"},"form":{"total":{"kind":"integer","label":"Line count"}}}}}`,
	} {
		var d Definition
		if err := json.Unmarshal([]byte(raw), &d); err != nil {
			t.Fatal(err)
		}
		if err := d.ValidateDraft(); err != nil {
			t.Errorf("%s: %v", raw, err)
		}
	}
	for _, raw := range []string{
		`{"nodes":{},"scope":"all"}`,
		`{"nodes":{},"button":{"position":101}}`,
		`{"nodes":{},"button":{"variant":"absent"}}`,
		`{"nodes":{},"button":{"icon":"unknown"}}`,
		`{"nodes":{},"button":{"color":"unknown"}}`,
		`{"nodes":{"stage":{"kind":"form","task":{"reject":"Dismiss"}}}}`,
		`{"nodes":{"stage":{"kind":"end","task":{"title":"Task"}}}}`,
		`{"nodes":{},"placements":["api","api"]}`,
		`{"nodes":{},"parameters":{"a":{"kind":"decimal[][]"}}}`,
		`{"nodes":{},"trigger":{"events":["bad"]}}`,
		`{"nodes":{"Node":{"kind":"end"}}}`,
		`{"nodes":{"node":{"kind":"invalid"}}}`,
		`{"nodes":{"node":{"kind":"wait","seconds":31536001}}}`,
		`{"nodes":{"node":{"kind":"foreach","limit":201}}}`,
		`{"nodes":{"node":{"kind":"read","id":{"ref":"context.id","literal":null}}}}`,
		`{"nodes":{"node":{"kind":"command","commands":[]}}}`,
		`{"nodes":{"node":{"kind":"command","commands":[{"op":"http","object":"Pending"}]}}}`,
		`{"nodes":{"node":{"kind":"http","with":{"amount":{}}}}}`,
	} {
		var d Definition
		if err := json.Unmarshal([]byte(raw), &d); err != nil {
			t.Fatal(err)
		}
		var issue *Issue
		if err := d.ValidateDraft(); !errors.As(err, &issue) || issue.Input == "" {
			t.Errorf("accepted %s, err=%v", raw, err)
		}
	}
}
