package postgres

import (
	"context"
	"errors"
	"testing"

	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
	"mpcrm/internal/iam"
)

func TestWorkflowDirectHTTPExecution(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	const origin = "https://api.example.org"
	calls := 0
	f.RecordRepository = f.WithWorkflowRequests(integrations.WorkflowRequests{
		Origins: integrations.WorkflowOrigins{origin},
		Send: func(_ context.Context, id string, p workflows.HTTPPayload) (workflows.HTTPResponse, error) {
			calls++
			if id == "" || p.URL != origin+"/invoices" || p.Method != "PATCH" || string(p.Body) != `{"amount":3}` {
				t.Fatal(id, p)
			}
			return workflows.HTTPResponse{Status: 409, ContentType: "application/json", Body: map[string]any{"result": "duplicate"}}, nil
		},
	})
	if list, err := f.WorkflowHTTPOrigins(ctx, f.admin); err != nil || len(list) != 1 || list[0] != origin {
		t.Fatal(list, err)
	}
	unprivileged := iam.Principal{SubjectID: records.NewID()}
	if list, err := f.WorkflowHTTPOrigins(ctx, unprivileged); err == nil || len(list) != 0 {
		t.Fatal("origin discovery without administrator", list, err)
	}
	draft := f.publish("fetch", `{"label":"Fetch","object":"Note","scope":"object","placements":["button"],"parameters":{"path":{"kind":"text","required":true}},"start":"request","nodes":{
	"request":{"kind":"http","http":{"origin":"https://api.example.org","method":"PATCH","url":{"ref":"input.path"},"bodyEntries":[{"key":{"literal":"amount"},"value":{"literal":3}}]},"next":"gate"},
	"gate":{"kind":"condition","test":{"expression":"{request.status} > 399"},"next":"record","else":"finish"},
	"record":{"kind":"command","commands":[{"op":"create","object":"Note","values":{"name":{"ref":"request.contentType"},"qty":{"ref":"request.status"}}}],"next":"finish"},
	"finish":{"kind":"end","result":{"ref":"request.body"}}}}`)
	run := func(path, token string) workflows.Run {
		receipt, err := f.StartWorkflow(ctx, f.admin, "fetch", "run", workflows.Input{Values: map[string]any{"path": path}}, token)
		if err != nil {
			t.Fatal(err)
		}
		f.drain()
		return f.run(receipt.ID)
	}
	completed := run("/invoices", "accepted")
	if completed.Status != "completed" || calls != 1 || completed.Result.(map[string]any)["result"] != "duplicate" {
		t.Fatal(completed)
	}
	if rows := f.rows(); len(rows) != 1 || rows[0].Values["name"] != "application/json" || rows[0].Values["qty"] != int64(409) {
		t.Fatal(rows)
	}
	if failed := run("https://other.example.org/invoices", "differentOrigin"); failed.Status != "failed" || calls != 1 {
		t.Fatal(failed)
	}
	f.RecordRepository = f.WithWorkflowRequests(integrations.WorkflowRequests{})
	if failed := run("/invoices", "disabled"); failed.Status != "failed" || calls != 1 {
		t.Fatal(failed)
	}
	if _, err := f.PublishWorkflow(ctx, f.admin, "fetch", draft.Revision, true); !errors.Is(err, records.ErrInvalid) {
		t.Fatal(err)
	}
}
