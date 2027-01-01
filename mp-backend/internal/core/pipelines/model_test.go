package pipelines

import (
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/resources"
)

func TestPipelineGraphPublication(t *testing.T) {
	const definition = `{
    "fields":{"phase":{"type":"enum","settings":{"options":["a","b","c"]}},"value":{"type":"integer"}},
    "settings":{"pipeline":{"field":"phase","stages":[
        {"key":"a","kind":"start","exit":[{"field":"value","op":"gt","value":2}]},
        {"key":"b","kind":"success"},{"key":"c","kind":"failure"}],
        "transitions":[
            {"from":"a","to":"b","roles":["` + metadata.GeneralRoleID + `"],"effects":[{"field":"value","kind":"set","value":12}]},
            {"from":"a","to":"c","required":["name"]},
            {"from":"c","to":"a","hooks":["onReopen"]}
        ]}}}`
	check := func(raw string) (*Model, error) {
		c, err := metadata.Load(resources.Factory(), fstest.MapFS{"definition/objects/Proposal.json": {Data: []byte(raw)}})
		if err != nil {
			return nil, err
		}
		models, err := Compile(c, c.Definitions())
		return models["Proposal"], err
	}
	const minimal = `{"fields":{"phase":{"type":"enum","settings":{"options":["done","open"]}}},
		"settings":{"pipeline":{"field":"phase","cancelLabel":"Decline",
		"stages":[{"key":"done","kind":"success"},{"key":"open","kind":"start"}],
		"transitions":[{"from":"open","to":"done"}]}}}`
	two, err := check(minimal)
	if err != nil || two.Start != "open" || two.Success != "done" || two.Failure != "" || two.CancelLabel != "" ||
		two.Transitions[0].Kind != "complete" || two.StageOrder[0] != "done" {
		t.Fatal(two, err)
	}
	for _, kind := range []string{"start", "success"} {
		if _, err := check(strings.Replace(minimal, kind, "normal", 1)); err == nil {
			t.Fatalf("accepted a pipeline without %s", kind)
		}
	}
	const duplicateFailure = `{"fields":{"phase":{"type":"enum","settings":{"options":["a","b","c","d"]}}},
		"settings":{"pipeline":{"field":"phase","stages":[
			{"key":"a","kind":"start"},{"key":"b","kind":"success"},{"key":"c","kind":"failure"},{"key":"d","kind":"failure"}],
			"transitions":[{"from":"a","to":"b"},{"from":"a","to":"c"},{"from":"a","to":"d"}]}}}`
	if _, err := check(duplicateFailure); err == nil {
		t.Fatal("accepted two cancellation outcomes")
	}
	m, err := check(definition)
	if err != nil {
		t.Fatal(err)
	}
	if m.Key != "main" || m.Select("") != m || m.Select("main") != m || m.VisitKey(m.Key) != "" {
		t.Fatal("unnamed primary must keep its historical identity")
	}
	named, err := check(strings.Replace(definition, `"field":"phase"`, `"field":"phase","key":"sales","label":"Sales"`, 1))
	if err != nil || named.Key != "sales" || named.Label != "Sales" || named.Select("") != named || named.VisitKey(named.Key) != "" {
		t.Fatal(named, err)
	}
	actions, err := check(strings.Replace(definition, `"field":"phase"`, `"field":"phase","completeLabel":" Win ","cancelLabel":"Decline"`, 1))
	if err != nil || actions.CompleteLabel != "Win" || actions.CancelLabel != "Decline" || actions.Success != "b" || actions.Failure != "c" {
		t.Fatal(actions, err)
	}
	if m.Start != "a" || m.Transitions[0].Kind != "complete" || m.Transitions[1].Kind != "cancel" || m.Transitions[2].Kind != "reopen" {
		t.Fatal(m)
	}
	if m.Transitions[0].Allows(&access.Membership{}) || !m.Transitions[0].Allows(&access.Membership{Roles: map[string]bool{metadata.GeneralRoleID: true}}) {
		t.Fatal("role check")
	}
	for _, pair := range [][2]string{
		{`"field":"phase"`, `"field":"phase","key":"not valid","label":"Name"`},
		{`"field":"phase"`, `"field":"phase","key":"sale","label":"  "`},
		{`"field":"phase"`, `"field":"phase","completeLabel":" "`},
		{`"field":"phase"`, `"field":"phase","cancelLabel":"` + strings.Repeat("x", 121) + `"`},
		{`"key":"b"`, `"key":"z"`},
		{`"key":"b"`, `"key":"a"`},
		{`"kind":"start"`, `"kind":"normal"`},
		{`"field":"phase"`, `"field":"value"`},
		{`"to":"c"`, `"to":"b"`},
		{`"to":"c"`, `"to":"c","disabled":true`},
		{`"to":"c"`, `"to":"b","disabled":true`},
		{`"from":"a","to":"c"`, `"from":"b","to":"c"`},
		{`"field":"value","op"`, `"field":"unknown","op"`},
		{`"required":["name"]`, `"required":["missing"]`},
		{`"kind":"set","value":12`, `"kind":"set","value":"oops"`},
		{`"kind":"set","value":12`, `"kind":"actor"`},
		{`"kind":"set","value":12`, `"kind":"clear","value":false`},
		{`"kind":"set","value":12`, `"kind":"now"`},
		{`"kind":"set","value":12`, `"kind":"set"`},
		{`"field":"value","kind":"set","value":12`, `"field":"phase","kind":"set","value":"c"`},
		{`"kind":"start"`, `"kind":"start","perAssignee":2`},
		{`"kind":"start"`, `"kind":"start","wip":0`},
		{`"kind":"start"`, `"kind":"start","limit":2`},
		{`"onReopen"`, `"onReopen","onReopen"`},
		{`"onReopen"`, `"bad name"`},
		{`"hooks":["onReopen"]`, `"conditions":[{"field":"absent","op":"eq","value":1}]`},
		{`"hooks":["onReopen"]`, `"automations":[{"key":"bad name","phase":"after"}]`},
		{`"hooks":["onReopen"]`, `"automations":[{"key":"prepare","phase":"unexpected"}]`},
		{`"hooks":["onReopen"]`, `"hooks":["onReopen"],"automations":[{"key":"onReopen","phase":"before"}]`},
	} {
		if _, err := check(strings.Replace(definition, pair[0], pair[1], 1)); err == nil {
			t.Errorf("accepted %v", pair)
		}
	}
}
