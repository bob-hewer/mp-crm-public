package postgres

import (
	"errors"
	"testing"

	"mpcrm/internal/core/metadata/publication"
	wf "mpcrm/internal/core/workflows"
)

func TestWorkflowNamedActionUpgrade(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	db := &Service{sessionPool: f.pool}
	live := f.publish("original", `{"label":"Original","object":"Note","scope":"object","placements":["button","api"],
		"start":"finish","nodes":{"finish":{"kind":"end"}}}`)
	receipt, err := f.StartWorkflow(ctx, f.admin, "original", "run", wf.Input{}, "before")
	if err != nil {
		t.Fatal(err)
	}
	live.Definition.Start = ""
	live.Definition.DraftTrigger = "webhook"
	draft, err := f.SaveWorkflow(ctx, f.admin, "original", live)
	if err != nil {
		t.Fatal(err)
	}

	// Recreate the preceding schema in the disposable fixture only.
	if _, err := f.pool.Exec(ctx, `DROP TABLE `+workflowActions+`,`+outgoingLaunches+`;
		ALTER TABLE `+accountRegistration+` DROP COLUMN outgoing_action_store;
		ALTER TABLE `+workflowRuns+` DROP COLUMN action_settings;
		ALTER TABLE `+accountRegistration+` DROP COLUMN workflow_action_store`); err != nil {
		t.Fatal(err)
	}
	if err := db.VerifyCatalog(ctx, f.snapshot()); !errors.Is(err, publication.ErrMigrationRequired) {
		t.Fatal("upgrade not detected", err)
	}
	for range 2 {
		if err := db.PublishCatalog(ctx, f.snapshot(), false); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.VerifyCatalog(ctx, f.snapshot()); err != nil {
		t.Fatal(err)
	}
	current, err := f.WorkflowDraft(ctx, f.admin, "original")
	if err != nil || current.Published != draft.Published || current.Revision != draft.Revision || current.Definition.DraftTrigger != "webhook" || current.Definition.Start != "" {
		t.Fatal("changed a saved draft", current, err)
	}
	replay, err := f.StartWorkflow(ctx, f.admin, "original", "run", wf.Input{}, "before")
	if err != nil || replay != receipt {
		t.Fatal(replay, err)
	}
	action, err := f.ManagedAction(ctx, f.admin, "original")
	if err != nil || action.Settings.Label != "Original" {
		t.Fatal(action, err)
	}
	action.Revision = 0
	action.Settings.Label = "Another"
	if _, err := f.SaveAction(ctx, f.admin, "another", action.ActionEdit); err != nil {
		t.Fatal(err)
	}
	if err := db.PublishCatalog(ctx, f.snapshot(), false); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"original", "another"} {
		if _, err := f.StartWorkflow(ctx, f.admin, key, "run", wf.Input{}, key); err != nil {
			t.Fatal(err)
		}
	}
	f.drain()
	runs, err := f.WorkflowRuns(ctx, f.admin, "original", "", 10)
	if err != nil || len(runs.Items) != 3 {
		t.Fatal(runs, err)
	}
	for _, run := range runs.Items {
		if run.Status != "completed" || run.Version != live.Published {
			t.Fatal(run)
		}
	}
	// An empty table of the right shape must not replace accepted settings.
	if _, err := f.pool.Exec(ctx, `ALTER TABLE `+workflowActions+` RENAME TO prior_actions;
		CREATE TABLE `+workflowActions+` (LIKE `+recordNamespace+`.prior_actions INCLUDING ALL)`); err != nil {
		t.Fatal(err)
	}
	if err := db.VerifyCatalog(ctx, f.snapshot()); err == nil || errors.Is(err, publication.ErrMigrationRequired) {
		t.Fatal("accepted replacement workflow action storage", err)
	}
}
