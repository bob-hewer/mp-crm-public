package workflows

import (
	"encoding/json"
	"testing"
	"time"
)

// P1: both generations of placeholders are data, not recursive templates.
func TestTaskTemplateValues(t *testing.T) {
	var task Task
	err := json.Unmarshal([]byte(`{"template":true,"title":"Check {input.name} / {{input.name}}","description":"{{CONCAT({input.name}, \"!\")}}","fields":{"description":{"literal":{"schemaVersion":1,"doc":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Hello {input.name}","marks":[{"type":"bold"}]}]}]}}},"priority":{"literal":"high"},"tags":{"literal":["first","second"]}}}`), &task)
	if err != nil {
		t.Fatal(err)
	}
	f := Frame{}
	f.Put("input.name", "text", "Visitor")
	rendered, err := task.Render(f, func(string) bool { return true })
	if err != nil || rendered.Title != "Check Visitor / Visitor" || rendered.Description != "Visitor!" {
		t.Fatal(rendered, err)
	}
	values, err := task.TaskValues(f, func(string) bool { return true })
	if err != nil || values["priority"] != "high" || len(values["tags"].([]any)) != 2 {
		t.Fatal(values, err)
	}
	b, _ := json.Marshal(values["description"])
	const want = `{"doc":{"content":[{"content":[{"marks":[{"type":"bold"}],"text":"Hello Visitor","type":"text"}],"type":"paragraph"}],"type":"doc"},"schemaVersion":1}`
	if string(b) != want {
		t.Fatal(string(b))
	}
}

func TestTaskTemplateTypedVisibility(t *testing.T) {
	var task Task
	err := json.Unmarshal([]byte(`{"fields":{"priority":{"expression":"TRIM({source.name})"}}}`), &task)
	if err != nil {
		t.Fatal(err)
	}
	f := Frame{}
	f.Put("source.name", "text", "high")
	if _, err := task.TaskValues(f, func(string) bool { return false }); err == nil {
		t.Fatal("copied a protected expression result into a task attribute")
	}
}

func TestTaskTemplateOnlyForHumanMove(t *testing.T) {
	move := Command{Object: "Task", Op: "update", Values: Bindings{"status": {Literal: json.RawMessage(`"completed"`)}}}
	n := Node{Kind: "command", Commands: []Command{move}, Task: Task{Title: "Resolve this move"}}
	if issue := n.draftIssue(); issue != "" {
		t.Fatal(issue)
	}
	n.Commands[0].Values = Bindings{"name": {Literal: json.RawMessage(`"new name"`)}}
	if issue := n.draftIssue(); issue != "task" {
		t.Fatal(issue)
	}
}

func TestTaskTemplateEmptyFormattedInputKeepsParagraph(t *testing.T) {
	task := Task{Template: true, Fields: &Bindings{"description": {Literal: json.RawMessage(
		`{"schemaVersion":1,"doc":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"{input.name}","marks":[{"type":"bold"}]}]}]}}`)}}}
	f := Frame{}
	f.Put("input.name", "text", nil)
	value, err := task.TaskDescription(f, func(string) bool { return true })
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(value)
	if err != nil || string(raw) != `{"doc":{"content":[{"type":"paragraph"}],"type":"doc"},"schemaVersion":1}` {
		t.Fatal(string(raw), err)
	}
}

func TestPublishedTaskTemplatesKeepLiteralBracesAndButtons(t *testing.T) {
	task := Task{Template: true, Title: "{SKU} {{input.name}}", Description: "{input.name}", Approve: "{{input.name}}"}
	f := Frame{}
	f.Put("input.name", "text", "Desk")
	rendered, err := task.Render(f, func(string) bool { return true })
	if err != nil || rendered.Title != "{SKU} Desk" || rendered.Description != "{input.name}" || rendered.Approve != "{{input.name}}" {
		t.Fatal(rendered, err)
	}
}

func TestTaskTemplateClockSurvivesReloadAndProjection(t *testing.T) {
	task := Task{Template: true, Fields: &Bindings{}, Title: "{fetch.name} at {{NOW()}}"}
	f := Frame{}
	f.Put("fetch.name", "text", "Desk")
	f.SetTaskTime(time.Date(2027, time.January, 1, 10, 30, 0, 0, time.UTC))
	raw, err := json.Marshal(f)
	if err != nil {
		t.Fatal(err)
	}
	f = Frame{}
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	rendered, err := task.Render(f, func(string) bool { return true })
	if err != nil || rendered.Title != "Desk at 2027-01-01T10:30:00Z" {
		t.Fatal(rendered, err)
	}
}
