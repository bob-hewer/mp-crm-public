package postgres

import (
	"errors"
	"fmt"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records"
	wf "mpcrm/internal/core/workflows"
	"mpcrm/internal/iam"
)

func TestWorkflowWebhookApprovalChecksOriginalIntegration(t *testing.T) {
	ctx := t.Context()
	r, pool, p := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"qty":{"type":"integer"}}}`)}})
	q, err := r.service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	f := workflowFixture{t, r.RecordRepository, pool, p, q}
	accounts := r.service.Accounts()
	key, err := accounts.IssueRecordKey(ctx, p, "Orders", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	api, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	role := fCreate(t, r, p, "Role", map[string]any{"name": "Initiator", "key": "initiator", "users": []any{map[string]any{"id": key.UserID}}})
	grants := []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}, {RoleID: role.ID, Action: "update", Scope: "all"}}
	publish := func(grants []records.RoleGrant) {
		t.Helper()
		if err := r.publishACL(ctx, p, "Note", records.ObjectACL{Grants: grants}); err != nil {
			t.Fatal(err)
		}
	}
	publish(grants)
	row := fCreate(t, r, p, "Note", map[string]any{"name": "Pending"})
	f.publish("order", fmt.Sprintf(`{"label":"Approve order","object":"Note","scope":"record","trigger":{"webhookKey":%q},
 "start":"confirm","nodes":{
  "confirm":{"kind":"approval","assignee":{"literal":%q},"next":"write","else":"end"},
  "write":{"kind":"command","commands":[{"op":"update","object":"Note","id":{"ref":"context.id"},"version":{"literal":1},"values":{"name":{"literal":"Confirmed"}}}],"next":"end"},
  "end":{"kind":"end"}}}`, key.ID, p.SubjectID))
	input := wf.Input{ID: row.ID}
	if _, err := f.StartWorkflow(ctx, p, "order", "webhook", input, "hook"); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("browser reached webhook", err)
	}
	receipt, err := f.StartWorkflow(ctx, api, "order", "webhook", input, "hook")
	if err != nil {
		t.Fatal(err)
	}
	rotated, err := accounts.RotateRecordKey(ctx, p, key.ID)
	if err != nil {
		t.Fatal(err)
	}
	f.drain()
	inbox, err := f.WorkflowInbox(ctx, p)
	if err != nil || len(inbox) != 1 || inbox[0].ID != receipt.ID || inbox[0].Object != "Note" || inbox[0].RecordID != row.ID || !inbox[0].Form["approved"].Required {
		t.Fatal(inbox, err)
	}
	answer := wf.Answer{Node: "confirm", Values: map[string]any{"approved": true}}
	publish(grants[:1])
	live, err := accounts.AuthenticateKey(ctx, rotated.Token)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.StartWorkflow(ctx, live, "order", "webhook", input, "hook"); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("receipt after loss of write permission", err)
	}
	if err := r.RespondWorkflow(ctx, p, receipt.ID, "answer", answer); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("approver became executor", err)
	}
	publish(grants)
	if err := accounts.RevokeRecordKey(ctx, p, key.ID); err != nil {
		t.Fatal(err)
	}
	if err := r.RespondWorkflow(ctx, p, receipt.ID, "answer", answer); !errors.Is(err, access.ErrInvalidCredential) {
		t.Fatal("revoked actor resumed", err)
	}
	if got := f.rows(); len(got) != 1 || got[0].Version != 1 {
		t.Fatal(got)
	}
}
