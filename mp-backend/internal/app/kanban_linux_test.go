package app

import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"testing"

	"mpcrm/internal/core/records"
)

func TestInstallationKanbanConditionsAcrossRestart(t *testing.T) {
	const entry, exit = "MP_KANBAN_IN_COND", "MP_KANBAN_OUT_COND"
	t.Setenv(entry, "true")
	t.Setenv(exit, "false")
	f := settingsServer(t)
	const manager = "/api/web/admin/metadata"
	const path = "/api/web/records/Proposal"
	var catalog struct{ Revision string }
	f.browser.call("GET", manager, "", nil, 200, &catalog)
	initial := []byte(fmt.Sprintf(`{"revision":%q,"objects":{"Proposal":{"fields":{"phase":{"type":"enum","settings":{"options":["new","won"]}}}}}}`, catalog.Revision))
	f.browser.call("POST", manager, f.csrf, initial, 200, &catalog)
	var existing records.Row
	f.browser.call("POST", path, f.csrf, []byte(`{"values":{"name":"Draft","phase":"won"}}`), 201, &existing)
	// Use the published source, including the catalog created from the initial options.
	var source struct {
		Objects map[string]map[string]json.RawMessage
	}
	f.browser.call("POST", "/api/web/admin/configuration/export", f.csrf, []byte(`{"objects":["Proposal"],"sourceOnly":true}`), 200, &source)
	source.Objects["Proposal"]["settings"] = json.RawMessage(`{"kanbanColumns":[{"field":"phase","key":"new","entry":[{"field":"name","op":"eq","value":"Ready"}],"exit":[{"field":"name","op":"eq","value":"Paid"}]}]}`)
	body, err := json.Marshal(map[string]any{"revision": catalog.Revision, "objects": source.Objects})
	if err != nil {
		t.Fatal(err)
	}
	f.browser.call("POST", manager+"/preview", f.csrf, body, 200, nil)
	f.browser.call("POST", manager, f.csrf, body, 200, nil)
	f.browser.call("PATCH", path+"/"+existing.ID, f.csrf, []byte(`{"version":1,"values":{"phase":"new"}}`), 400, nil)
	f.browser.call("PATCH", path+"/"+existing.ID, f.csrf, []byte(`{"version":1,"values":{"name":"Ready","phase":"new"}}`), 200, nil)
	check := func(on bool) string {
		t.Helper()
		var view records.RecordSchema
		etag := f.browser.call("GET", path+"/schema", "", nil, 200, &view).Get("ETag")
		if view.Kanban == nil || !view.Kanban.Manage || view.Kanban.EntryConditions != on || view.Kanban.ExitConditions == on {
			t.Fatal("stale browser capabilities", view.Kanban)
		}
		return etag
	}
	before := check(true)
	create := []byte(`{"values":{"name":"Draft","phase":"new"}}`)
	f.browser.call("POST", path, f.csrf, create, 400, nil)
	var attempt struct{ Revision string }
	f.change(map[string]string{entry: "false", exit: "true"}, 202, &attempt)
	f.waitForState("ready")
	f.revision = strconv.Quote(attempt.Revision)
	if after := check(false); after == before {
		t.Fatal("settings change reused editor tag", after)
	}
	var row records.Row
	f.browser.call("POST", path, f.csrf, create, 201, &row)
	move := []byte(`{"version":1,"values":{"phase":"won"}}`)
	f.browser.call("PATCH", path+"/"+row.ID, f.csrf, move, 400, nil)
	f.reboot()
	check(false)
	f.browser.call("PATCH", path+"/"+row.ID, f.csrf, move, 400, nil)
	f.reset(entry, exit)
	check(true)
	f.browser.call("PATCH", path+"/"+row.ID, f.csrf, move, 200, nil)
}

func TestInstallationKanbanRequiredAcrossRestart(t *testing.T) {
	const entry, exit = "MP_KANBAN_IN_REQUIRED", "MP_KANBAN_OUT_REQUIRED"
	t.Setenv(entry, "true")
	t.Setenv(exit, "false")
	f := settingsServer(t)
	const manager = "/api/web/admin/metadata"
	const path = "/api/web/records/Proposal"
	var catalog struct{ Revision string }
	f.browser.call("GET", manager, "", nil, 200, &catalog)
	body := []byte(fmt.Sprintf(`{"revision":%q,"objects":{"Proposal":{"fields":{"phase":{"type":"enum","settings":{"options":["new","won"]}},"amount":{"type":"integer"}},"settings":{"kanbanColumns":[{"field":"phase","key":"new","required":["amount"],"exitRequired":["amount"]}]}}}}`, catalog.Revision))
	f.browser.call("POST", manager+"/preview", f.csrf, body, 200, nil)
	f.browser.call("POST", manager, f.csrf, body, 200, nil)
	check := func(in bool) string {
		t.Helper()
		var view records.RecordSchema
		tag := f.browser.call("GET", path+"/schema", "", nil, 200, &view).Get("ETag")
		if view.Kanban == nil || view.Kanban.EntryRequired != in || view.Kanban.ExitRequired == in || !view.Kanban.EntryConditions || view.Kanban.ExitConditions {
			t.Fatal("stale or coupled switches", view.Kanban)
		}
		return tag
	}
	before := check(true)
	create := []byte(`{"values":{"name":"Draft","phase":"new"}}`)
	f.browser.call("POST", path, f.csrf, create, 400, nil)
	var attempt struct{ Revision string }
	f.change(map[string]string{entry: "false", exit: "true"}, 202, &attempt)
	f.waitForState("ready")
	f.revision = strconv.Quote(attempt.Revision)
	if check(false) == before {
		t.Fatal("required settings reused editor tag")
	}
	var row records.Row
	f.browser.call("POST", path, f.csrf, create, 201, &row)
	move := []byte(`{"version":1,"values":{"phase":"won"}}`)
	f.browser.call("POST", path+"/"+row.ID+"/validate", f.csrf, move, 400, nil)
	f.reboot()
	check(false)
	f.browser.call("PATCH", path+"/"+row.ID, f.csrf, move, 400, nil)
	corrected := []byte(`{"version":1,"values":{"phase":"won","amount":0}}`)
	f.browser.call("POST", path+"/"+row.ID+"/validate", f.csrf, corrected, 200, nil)
	f.browser.call("PATCH", path+"/"+row.ID, f.csrf, corrected, 200, &row)
	if row.Version != 2 || row.Values["amount"] != float64(0) || row.Values["phase"] != "won" {
		t.Fatal("incomplete drop", row)
	}
	f.reset(entry, exit)
	check(true)
	f.browser.call("POST", path, f.csrf, create, 400, nil)
}

func TestInstallationKanbanAutomationsAcrossRestart(t *testing.T) {
	const entry, exit = "MP_KANBAN_IN_AUTO", "MP_KANBAN_OUT_AUTO"
	t.Setenv(entry, "true")
	t.Setenv(exit, "false")
	f := settingsServer(t)
	const manager = "/api/web/admin/metadata"
	const path = "/api/web/records/Proposal"
	var catalog struct{ Revision string }
	f.browser.call("GET", manager, "", nil, 200, &catalog)
	body := []byte(fmt.Sprintf(`{"revision":%q,"objects":{"Proposal":{"fields":{"phase":{"type":"enum","settings":{"options":["new","won"]}}},"settings":{"kanbanColumns":[{"field":"phase","key":"new","entryAutomations":[{"key":"mark","phase":"before"}],"exitAutomations":[{"key":"mark","phase":"before"}]}]}}}}`, catalog.Revision))
	f.browser.call("POST", manager+"/preview", f.csrf, body, 200, nil)
	f.browser.call("POST", manager, f.csrf, body, 200, nil)
	const workflow = "/api/web/admin/workflows/mark"
	definition := []byte(`{"revision":0,"definition":{"label":"Mark","object":"Proposal","scope":"record","trigger":{"pipeline":true},"start":"mark","nodes":{"mark":{"kind":"command","commands":[{"op":"update","object":"Proposal","id":{"ref":"context.id"},"version":{"ref":"context.version"},"values":{"name":{"ref":"context.to"}}}]}}}}`)
	f.browser.call("PUT", workflow, f.csrf, definition, 200, nil)
	f.browser.call("POST", workflow+"/publish", f.csrf, []byte(`{"revision":1,"published":0,"active":true}`), 200, nil)
	check := func(in bool) string {
		t.Helper()
		var view records.RecordSchema
		tag := f.browser.call("GET", path+"/schema", "", nil, 200, &view).Get("ETag")
		if view.Kanban == nil || view.Kanban.EntryAutomations != in || view.Kanban.ExitAutomations == in || !view.Kanban.EntryConditions || view.Kanban.ExitConditions {
			t.Fatal("stale or coupled switches", view.Kanban)
		}
		return tag
	}
	before := check(true)
	var row records.Row
	f.browser.call("POST", path, f.csrf, []byte(`{"values":{"name":"Draft","phase":"new"}}`), 201, &row)
	if row.Values["name"] != "new" || row.Version != 1 {
		t.Fatal("creation", row)
	}
	move := func(version int, phase, want string) {
		t.Helper()
		body := []byte(fmt.Sprintf(`{"version":%d,"values":{"name":"Draft","phase":%q}}`, version, phase))
		f.browser.call("PATCH", path+"/"+row.ID, f.csrf, body, 200, &row)
		if row.Values["name"] != want || row.Version != int64(version+1) {
			t.Fatal("move", phase, row)
		}
	}
	move(1, "won", "Draft")
	var attempt struct{ Revision string }
	f.change(map[string]string{entry: "false", exit: "true"}, 202, &attempt)
	f.waitForState("ready")
	f.revision = strconv.Quote(attempt.Revision)
	if check(false) == before {
		t.Fatal("automation settings reused editor tag")
	}
	move(2, "new", "Draft")
	f.reboot()
	check(false)
	move(3, "won", "won")
	f.reset(entry, exit)
	check(true)
	move(4, "new", "new")
}

func TestInstallationKanbanRoutesAcrossRestart(t *testing.T) {
	const switchName = "MP_KANBAN_TRANS"
	t.Setenv(switchName, "false")
	f := settingsServer(t)
	const manager = "/api/web/admin/metadata"
	const path = "/api/web/records/Task"
	var catalog struct{ Revision string }
	f.browser.call("GET", manager, "", nil, 200, &catalog)
	var row records.Row
	f.browser.call("POST", path, f.csrf, []byte(`{"values":{"name":"Existing task"}}`), 201, &row)
	doc := []byte(fmt.Sprintf(`{"revision":%q,"objects":{"Task":{"settings":{"kanbanColumns":[{"field":"status","key":"open","disabledTargets":["completed"]}]}}}}`, catalog.Revision))
	// Publication validates a suspended route too. None of these failures
	// can advance the revision or prevent the following valid publication.
	for _, targets := range []string{`["open"]`, `["completed","completed"]`, `["unknown"]`} {
		invalid := strings.Replace(string(doc), `["completed"]`, targets, 1)
		f.browser.call("POST", manager, f.csrf, []byte(invalid), 400, nil)
	}
	f.browser.call("POST", manager+"/preview", f.csrf, doc, 200, nil)
	f.browser.call("POST", manager, f.csrf, doc, 200, nil)
	check := func(enabled bool) string {
		t.Helper()
		var view records.RecordSchema
		tag := f.browser.call("GET", path+"/schema", "", nil, 200, &view).Get("ETag")
		if view.Kanban == nil || !view.Kanban.Manage || view.Kanban.Transitions != enabled {
			t.Fatal("stale browser capabilities", view.Kanban)
		}
		return tag
	}
	before := check(false)
	var change struct{ Revision string }
	f.change(map[string]string{switchName: "true"}, 202, &change)
	f.waitForState("ready")
	f.revision = strconv.Quote(change.Revision)
	if check(true) == before {
		t.Fatal("transition switch must invalidate the editor tag")
	}
	move := []byte(`{"version":1,"values":{"status":"completed"}}`)
	f.browser.call("PATCH", path+"/"+row.ID, f.csrf, move, 400, nil)
	f.reboot()
	check(true)
	f.browser.call("PATCH", path+"/"+row.ID, f.csrf, move, 400, nil)
	f.reset(switchName)
	check(false)
	f.browser.call("PATCH", path+"/"+row.ID, f.csrf, move, 200, nil)
}
