package workflows

import (
	"encoding/json"
	"testing"

	"mpcrm/internal/core/metadata"
	"mpcrm/resources"
)

func TestWorkflowTaskUsesWritableAttributes(t *testing.T) {
	catalog, err := metadata.Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	frame := Frame{}
	frame.Put("context.actor", "uuid", "1372d067-63e6-4177-a3e0-db290ceca27b")
	cmd := Command{Object: "Task", Op: "create", Values: Bindings{
		"name":       {Literal: json.RawMessage(`"Call"`)},
		"assigneeId": {Ref: "context.actor"},
	}}
	if cmd.Kinds(catalog)["assigneeId"] != "uuid" || !cmd.validate(catalog, frame) {
		t.Fatal("cannot assign the task to the initiator")
	}
	for _, invalid := range []string{"assigneeName", "assignee", "createdAt", "unknown"} {
		cmd.Values[invalid] = Binding{Ref: "context.actor"}
		if cmd.validate(catalog, frame) {
			t.Errorf("accepted %s", invalid)
		}
		delete(cmd.Values, invalid)
	}
}
