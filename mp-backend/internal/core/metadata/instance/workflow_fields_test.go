package instance

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

func TestPublishWorkflowFields(t *testing.T) {
	f := newSubmitRecoveryFixture(t)
	ctx := t.Context()
	actor := access.Principal{SubjectID: records.NewID()}
	f.db.PublishObjectDefinitions = func(_ context.Context, next *metadata.Catalog, expected string, p access.Principal, _ ...metadata.RetypeConfirmation) error {
		if expected != f.accepted || p.SubjectID != actor.SubjectID {
			t.Fatal("publication authority", expected, p)
		}
		f.accepted = next.Digest()
		return nil
	}
	input := metadata.WorkflowFieldRequest{Object: "Lead", Key: "privateScore", Type: "integer", Label: "Private score", Revision: f.base}
	add := func() {
		t.Helper()
		rev, err := f.service.CreateWorkflowField(ctx, actor, input)
		if err != nil || rev == input.Revision || rev != f.accepted {
			t.Fatal(rev, err)
		}
		if _, err = f.service.CreateWorkflowField(ctx, actor, input); !errors.Is(err, metadata.ErrRevisionConflict) {
			t.Fatal("stale revision", err)
		}
		input.Revision = rev
		if _, err = f.service.CreateWorkflowField(ctx, actor, input); !errors.Is(err, metadata.ErrRevisionConflict) {
			t.Fatal("duplicate key", err)
		}
	}
	add()
	input.Key, input.PublishExternal = "publicScore", true
	add()
	active := f.service.Snapshot()
	if field, _, ok := active.ForWorkflowSteps().RecordField("Lead", "privateScore"); !ok || string(field.Settings["label"]) != `"Private score"` {
		t.Fatal("workflow field lost its display label")
	}
	if active.FieldUse("Lead", "privateScore").Visible || active.FieldUse("Lead", "publicScore").Calculable || len(active.ServiceFields("Lead", true)) != 1 || !active.ForWorkflowSteps().FieldUse("Lead", "privateScore").Visible {
		t.Fatal("invalid visibility")
	}
	for _, cat := range []*metadata.Catalog{active, active.ForWorkflowSteps()} {
		if _, err := cat.QueryPath("Lead", "privateScore", false); err == nil {
			t.Fatal("private score usable as query path")
		}
		if _, err := cat.CalculationPath("Lead", "publicScore"); err == nil {
			t.Fatal("public score usable as calculation input")
		}
	}
	for _, obj := range active.ManagerView().Objects {
		if obj.Key == "Lead" {
			for _, field := range obj.Fields {
				if field.Key == input.Key {
					t.Fatal("manager exposed service field")
				}
			}
		}
	}
	if _, err := f.service.SubmitAs(ctx, actor, f.accepted, map[string]json.RawMessage{"Lead": json.RawMessage(`{"fields":{"publicScore":{"type":"short_text"}}}`)}); !errors.Is(err, metadata.ErrChangeForbidden) {
		t.Fatal("ordinary override", err)
	}
	if _, err := f.service.SubmitAs(ctx, actor, f.accepted, f.documents); err != nil {
		t.Fatal(err)
	}
	if len(f.service.Snapshot().ServiceFields("Lead", false)) != 2 {
		t.Fatal("ordinary save lost service fields")
	}
}
