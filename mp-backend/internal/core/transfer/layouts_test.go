package transfer

import (
	"encoding/json"
	"slices"
	"strconv"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
)

func TestLegacyTaskBuiltinLayout(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	// The v1 default task detail used these work rows, followed by every
	// remaining visible field and the task information block.
	work := [][]string{
		{"name"}, {"dueAt", "allDay"}, {"startAt", "scheduledEndAt", "duration"},
		{"assignee", "priority", "completed"}, {"lists", "contexts"},
		{"parent", "subtasks"}, {"isCrmRoot"}, {"taskOutcome"}, {"boardId"},
		{"stageId"}, {"typeId"}, {"requestedResources"}, {"requestedPerformers"},
		{"predecessors"}, {"successors"}, {"descriptionMarkdown"},
	}
	block := func(title string, groups [][]string) map[string]any {
		var rows []map[string]any
		for _, fields := range groups {
			columns := make([]map[string]any, len(fields))
			for i, field := range fields {
				columns[i] = map[string]any{"fields": []string{field}}
			}
			rows = append(rows, map[string]any{"columns": columns})
		}
		return map[string]any{"titleKey": title, "rows": rows}
	}
	info := [][]string{{"completedAt"}, {"$createdAt"}, {"$createdBy"}, {"$updatedAt"}, {"$updatedBy"}}
	want := []string{"deadline", "allDay", "start", "end", "duration", "assignee",
		"priority", "status", "list", "parentTask", "subtasks", "isCrmRoot", "board", "taskType",
		"requestedResources", "requestedPerformers", "predecessors", "successors", "description",
		"completedAt", "createdAt", "createdBy", "updatedAt", "updatedBy"}
	for _, kind := range []string{"detail", "compact"} {
		doc, err := json.Marshal(map[string]any{"entity": "Task", "kind": kind, "formatVersion": 2,
			"blocks": []any{block("taskOverview", work), block("taskRecordInfo", info)}})
		if err != nil {
			t.Fatal(err)
		}
		result, err := ConvertPresentation(cat, map[string][]byte{"layout:Task:" + kind: doc})
		if err != nil || len(result.Layouts) != 1 || len(result.Warnings) != 0 {
			t.Fatal(kind, err, result.WarningDetails)
		}
		layout := result.Layouts[0]
		groups := relationGroups(t, layout, 5)
		if layout.Kind != kind || !slices.Equal(layout.Layout.Fields, want) || groups[1].Widget != "taskContexts" ||
			groups[3].Style != "tile" || groups[3].TitleKey != "taskRecordInfo" ||
			groups[4].Widget != "resources" || len(groups[4].Rows) != 0 ||
			!slices.Equal(slices.Concat(groups[0].Rows...), want[:9]) ||
			!slices.Equal(slices.Concat(groups[2].Rows...), want[9:19]) ||
			!slices.Equal(slices.Concat(groups[3].Rows...), want[19:]) {
			t.Fatal(kind, layout.Layout.Fields, groups)
		}
	}
	for _, field := range []string{"subtasks", "successors", "isCrmRoot", "completedAt"} {
		if !records.ReadableField(cat, access.Principal{}, "Task", field) || records.WritableField(cat, access.Principal{}, "Task", field, false) {
			t.Fatal("expected read-only task field", field)
		}
	}
	for _, field := range []string{"importedCompletedAt", "importedCrmRoot"} {
		if records.ReadableField(cat, access.Principal{}, "Task", field) {
			t.Fatal("old private snapshot became readable", field)
		}
	}
}

func TestLegacyCardRecordInfoTiles(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	doc := []byte(`{"entity":"Task","kind":"detail","formatVersion":5,
		"main":{"kind":"group","children":[{"kind":"field","field":"dueAt"},
			{"kind":"field","field":"$updatedBy","labelPosition":"left","title":"Editor","widthUnits":2}]},
		"tabs":[{"id":"info","titleKey":"taskRecordInfo","widgets":[
			{"kind":"field","field":"completedAt","height":0.5},{"kind":"field","field":"$createdAt"}]}],
		"cardTabs":[{"id":"first","sectionIds":["info"]}]}`)
	result, err := ConvertPresentation(cat, map[string][]byte{"layout:Task:detail": doc})
	if err != nil || len(result.Layouts) == 0 || len(result.Warnings) != 0 {
		t.Fatal(err, result.WarningDetails)
	}
	for _, layout := range result.Layouts {
		var tabs []cardTab
		if err := json.Unmarshal(layout.Layout.Content, &tabs); err != nil || len(tabs) != 1 {
			t.Fatal(err, tabs)
		}
		styles := map[string]string{}
		for _, group := range tabs[0].Groups {
			for _, row := range group.Rows {
				for _, field := range row {
					p := group.Settings[field]
					if field == "updatedBy" && (p.Title != "Editor" || p.Units != 2) {
						t.Fatal("lost placement options", p)
					}
					styles[field] = group.Style
					if p.Style != "" {
						styles[field] = p.Style
					}
				}
			}
		}
		if styles["deadline"] != "linear" || styles["updatedBy"] != "tile" || styles["createdAt"] != "tile" || styles["completedAt"] != "tile" {
			t.Fatal(layout.Kind, styles)
		}
	}
}

func TestLegacyTaskResourceService(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	sections := map[string][]byte{
		"layout:Task:create":        []byte(`{"entity":"Task","kind":"create","formatVersion":3,"fields":["name","dueAt"]}`),
		"layout:Task:detail":        []byte(`{"entity":"Task","kind":"detail","formatVersion":3,"fields":["name","dueAt"]}`),
		"layout:Task:mobile_detail": []byte(`{"entity":"Task","kind":"mobile_detail","formatVersion":3,"fields":["name","dueAt"]}`),
	}
	result, err := ConvertPresentation(cat, sections)
	if err != nil || len(result.Layouts) != 2 || len(result.Warnings) != 0 {
		t.Fatal(err, result.WarningDetails)
	}
	for _, layout := range result.Layouts {
		if !slices.Equal(layout.Layout.Fields, []string{"deadline"}) {
			t.Fatal(layout.Kind, layout.Layout.Fields)
		}
		switch layout.Kind {
		case "detail":
			if groups := relationGroups(t, layout, 2); groups[1].Widget != "resources" {
				t.Fatal(groups)
			}
		case "create":
			if groups := relationGroups(t, layout, 1); groups[0].Widget != "fields" {
				t.Fatal(groups)
			}
		default:
			t.Fatal(layout.Kind)
		}
	}
}

func requireLayoutWarning(t *testing.T, result Presentation, code string, location WarningLocation) {
	t.Helper()
	for _, issue := range result.WarningDetails {
		if issue.Code == code && slices.Contains(issue.Examples, location) {
			return
		}
	}
	t.Fatalf("missing %s at %+v in %+v", code, location, result.WarningDetails)
}

func TestLegacyLayoutTaskStatusPlacements(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	legacy, err := ConvertPresentation(cat, map[string][]byte{
		"layout:Task:detail": []byte(`{"entity":"Task","kind":"detail","formatVersion":3,"fields":["taskOutcome","priority","completed","stageId"]}`),
	})
	if err != nil || len(legacy.Warnings) != 0 || len(legacy.Layouts) != 1 || !slices.Equal(legacy.Layouts[0].Layout.Fields, []string{"priority", "status"}) {
		t.Fatal(err, legacy)
	}
	for _, test := range []struct {
		first, second string
		want          []string
	}{
		{"completed", "stageId", nil},
		{"stageId", "completed", nil},
		{"completed", "taskOutcome", nil},
		{"taskOutcome", "stageId", nil},
		{"taskOutcome", "taskOutcome", []string{"legacy_placement_duplicate"}},
		{"stageId", "stageId", []string{"legacy_placement_duplicate"}},
		{"completed", "completed", []string{"legacy_placement_duplicate"}},
	} {
		doc := []byte(`{"entity":"Task","kind":"detail","formatVersion":5,
			"main":{"kind":"group","children":[{"kind":"field","field":"` + test.first + `","labelWidth":112},{"kind":"field","field":"` + test.second + `","labelWidth":150}]},
			"tabs":[{"id":"summary"}],"cardTabs":[{"id":"first","sectionIds":["summary"]}]}`)
		result, err := ConvertPresentation(cat, map[string][]byte{"layout:Task:detail": doc})
		if err != nil || len(result.Layouts) != 2 || !slices.Equal(result.Warnings, test.want) {
			t.Error(test, err, result.WarningDetails)
			continue
		}
		for _, layout := range result.Layouts {
			group := relationGroups(t, layout, 2)[0]
			width := 112
			if test.first == "taskOutcome" && test.second != test.first {
				width = 150
			}
			if !slices.Equal(slices.Concat(group.Rows...), []string{"status"}) || group.Settings["status"].LabelWidth != width {
				t.Fatal(test, group)
			}
		}
	}
}

func TestLegacyLayoutRelatedViewAvailability(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{
		"definition/objects/Artist.json": {Data: []byte(`{"fields":{"contacts":{"type":"relation_many"},"other":{"type":"relation_many"}},
			"relations":{"contacts":{"targets":["Contact"]},"other":{"targets":["Contact"]}}}`)},
		"definition/objects/Contact.json": {Data: []byte(`{"fields":{"artists":{"type":"relation_many"},"active":{"type":"boolean"},"starts":{"type":"date"},
			"stage":{"type":"enum","settings":{"options":["open","closed"]}}},
			"relations":{"artists":{"targets":["Artist"],"inverseOf":"contacts"}}}`)},
	})
	const board = `"kanban":{"enabled":true,"statusField":"stage"}`
	const calendar = `"calendar":{"enabled":true,"startField":"starts"}`
	const both = board + "," + calendar
	const all = `["table","kanban","calendar"]`
	for _, test := range []struct {
		field, views, requested string
		want, warnings          []string
	}{
		{"contacts", "", all, nil, nil},
		{"other", both, all, nil, nil},
		{"contacts", board, all, []string{"table", "kanban"}, nil},
		{"contacts", calendar, all, []string{"table", "calendar"}, nil},
		{"contacts", both, all, []string{"table", "kanban", "calendar"}, nil},
		{"contacts", both, `["calendar","kanban","table"]`, []string{"calendar", "kanban", "table"}, nil},
		{"contacts", both, `["calendar","kanban","calendar"]`, []string{"calendar", "kanban"}, nil},
		{"contacts", both, `["calendar"]`, []string{"calendar"}, nil},
		{"contacts", both, `["table"]`, nil, nil},
		{"contacts", strings.Replace(both, "stage", "missing", 1), all, []string{"table", "calendar"}, []string{"legacy_board_group"}},
		{"contacts", strings.Replace(both, "stage", "active", 1), all, []string{"table", "calendar"}, []string{"legacy_board_group"}},
		{"contacts", strings.Replace(both, "starts", "missing", 1), all, []string{"table", "kanban"}, []string{"legacy_calendar_mapping"}},
	} {
		result, err := ConvertPresentation(cat, map[string][]byte{
			"entity:Contact": []byte(`{"key":"Contact","ui":{"recordViews":{` + test.views + `}}}`),
			"layout:Artist:detail": []byte(`{"entity":"Artist","kind":"detail","formatVersion":5,
				"tabs":[{"id":"details","widgets":[{"kind":"relation","id":"a","field":"` + test.field + `",
					"view":{"views":` + test.requested + `,"cardFields":["name"],"calendarFields":["name"],"columns":["name"],
						"sort":{"field":"name","direction":"desc"},"filters":[{"field":"active","op":"eq","value":true}]}}]}],
				"cardTabs":[{"id":"home","sectionIds":["details"]}]}`),
		})
		if err != nil || len(result.Layouts) != 2 {
			t.Fatal(test, err)
		}
		if !slices.Equal(result.Warnings, test.warnings) {
			t.Error(test, result.WarningDetails)
		}
		for _, layout := range result.Layouts {
			table := relationGroups(t, layout, 1)[0].Settings[test.field].Tables["Contact"]
			if !slices.Equal(table.Views, test.want) ||
				slices.Equal(table.BoardFields, []string{"name"}) != slices.Contains(test.want, "kanban") ||
				slices.Equal(table.CalendarFields, []string{"name"}) != slices.Contains(test.want, "calendar") {
				t.Error("unexpected expanded relation views", test, table)
			}
			if !slices.Equal(table.Columns, []string{"name"}) || len(table.Sort) != 1 || table.Sort[0].Field != "name" ||
				!table.Sort[0].Desc || string(table.Filter) != `{"field":"active","op":"eq","value":true}` {
				t.Fatal(test, table, string(table.Filter))
			}
		}
	}
	for _, test := range []struct {
		field, views, display string
		warnings              []string
	}{
		{"contacts", "", "tags", nil},
		{"other", both, "list", nil},
		{"contacts", both, "list", []string{"legacy_relation_view"}},
	} {
		result, err := ConvertPresentation(cat, map[string][]byte{
			"entity:Contact": []byte(`{"key":"Contact","ui":{"recordViews":{` + test.views + `}}}`),
			"layout:Artist:detail": []byte(`{"entity":"Artist","kind":"detail","formatVersion":5,
				"tabs":[{"id":"details","widgets":[{"kind":"relation","id":"a","field":"` + test.field + `",
					"miniTable":{"display":"` + test.display + `"},"view":{"views":` + all + `}}]}],
				"cardTabs":[{"id":"home","sectionIds":["details"]}]}`),
		})
		if err != nil || len(result.Layouts) != 2 || !slices.Equal(result.Warnings, test.warnings) {
			t.Error(test, err, result.WarningDetails)
		}
	}
}

func TestLegacyLayoutRelatedViewFieldLimit(t *testing.T) {
	fields := map[string]any{
		"artists": map[string]string{"type": "relation_many"},
		"stage":   map[string]any{"type": "enum", "settings": map[string]any{"options": []string{"open", "closed"}}},
		"starts":  map[string]string{"type": "date"},
	}
	keys := make([]string, 1001)
	for i := range keys {
		keys[i] = "field" + strconv.Itoa(i)
		fields[keys[i]] = map[string]string{"type": "short_text"}
	}
	cat := entityCatalog(t, fstest.MapFS{
		"definition/objects/Artist.json": {Data: []byte(`{"fields":{"contacts":{"type":"relation_many"}},
			"relations":{"contacts":{"targets":["Contact"]}}}`)},
		"definition/objects/Contact.json": {Data: []byte(`{"fields":` + string(entityJSON(fields)) + `,
			"relations":{"artists":{"targets":["Artist"],"inverseOf":"contacts"}}}`)},
	})
	result, err := ConvertPresentation(cat, map[string][]byte{
		"entity:Contact": []byte(`{"key":"Contact","ui":{"recordViews":{
			"kanban":{"enabled":true,"statusField":"stage"},"calendar":{"enabled":true,"startField":"starts"}}}}`),
		"layout:Artist:detail": []byte(`{"entity":"Artist","kind":"detail","formatVersion":5,
			"tabs":[{"id":"details","widgets":[{"kind":"relation","id":"a","field":"contacts",
				"view":{"views":["kanban","calendar"],"cardFields":` + string(entityJSON(keys)) + `}}]}],
			"cardTabs":[{"id":"home","sectionIds":["details"]}]}`),
	})
	if err != nil || len(result.Layouts) != 2 || !slices.Equal(result.Warnings, []string{"legacy_placement_limit"}) {
		t.Fatal(err, result.WarningDetails)
	}
	for _, layout := range result.Layouts {
		table := relationGroups(t, layout, 1)[0].Settings["contacts"].Tables["Contact"]
		if !slices.Equal(table.BoardFields, keys[:1000]) || !slices.Equal(table.CalendarFields, keys[:1000]) {
			t.Fatal("unexpected board or calendar projection", len(table.BoardFields), len(table.CalendarFields))
		}
	}
}

func TestLegacyLayoutTaskFixedTemplateFields(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	const deadline = `{"kind":"field","field":"dueAt","height":1}`
	const fixed = deadline + `,{"kind":"field","field":"descriptionMarkdown","y":1,"height":1},{"kind":"field","field":"tags","y":2,"height":1}`
	for _, test := range []struct{ main, inbox string }{{fixed, deadline}, {deadline, fixed}} {
		doc := []byte(`{"entity":"Task","kind":"detail","formatVersion":5,
			"main":{"kind":"group","children":[` + test.main + `]},
			"taskListTemplates":{"inbox":[` + test.inbox + `]},
			"tabs":[{"id":"details"}],"cardTabs":[{"id":"home","sectionIds":["details"]}]}`)
		result, err := ConvertPresentation(cat, map[string][]byte{"layout:Task:detail": doc})
		if err != nil || len(result.Layouts) != 2 || len(result.Warnings) != 0 {
			t.Fatal(err, result.WarningDetails)
		}
		for _, layout := range result.Layouts {
			if !slices.Equal(layout.Layout.Fields, []string{"deadline", "description"}) {
				t.Fatal(layout.Layout.Fields)
			}
		}
	}
}

func TestLegacyLayoutTaskTemplatesWithoutMainGroup(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	result, err := ConvertPresentation(cat, map[string][]byte{
		"layout:Task:detail": []byte(`{"entity":"Task","kind":"detail","formatVersion":4,"left":["dueAt"],
			"taskListTemplates":{"inbox":[{"kind":"field","field":"priority"}]},"tabs":[{"id":"details"}]}`),
	})
	if err != nil || len(result.Layouts) != 2 || len(result.Warnings) != 0 {
		t.Fatal(err, result.WarningDetails)
	}
	for _, layout := range result.Layouts {
		if !slices.Equal(layout.Layout.Fields, []string{"deadline"}) {
			t.Fatal(layout.Layout.Fields)
		}
	}
}

func TestLegacyLayoutUnusedTaskOpening(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{
		"definition/objects/Service.json": {Data: []byte(`{"fields":{"name":{"type":"short_text"}}}`)},
	})
	result, err := ConvertPresentation(cat, map[string][]byte{
		"entity:Service": []byte(`{"key":"Service","ui":{"recordOpening":{"taskList":{"view":"full_modal"},"table":{"view":"standard_modal"}}}}`),
	})
	if err != nil || len(result.Warnings) != 0 || len(result.Preferences) != 1 {
		t.Fatal(err, result.WarningDetails)
	}
	if got := string(result.Preferences[0].Values["recordOpening.Service"]); got != `{"table":{"create":"dialog","view":"dialog"}}` {
		t.Fatal(got)
	}
}

func TestLegacyLayoutHiddenTagMembership(t *testing.T) {
	files := fstest.MapFS{}
	archive := Archive{sections: map[string][]byte{
		"entity:Tag": []byte(`{"formatVersion":2,"key":"Tag","titleField":"name","fields":{"name":{"type":"short_text"}}}`),
		"entity:Contact": []byte(`{"formatVersion":2,"key":"Contact","titleField":"name","fields":{
			"name":{"type":"short_text"},
			"tags":{"type":"relation_many","presentation":{"list":false,"create":false,"detail":false,"compact":false,"layoutEditor":false,"copyable":false}},
			"privateNote":{"type":"short_text","presentation":{"list":false}}
		},"relations":{"tags":{"kind":"many_to_many","sourceField":"tags","target":"Tag"}}}`),
		"layout:Contact:list": []byte(`{"entity":"Contact","kind":"list","formatVersion":3,
			"blocks":[{"rows":[{"columns":[{"fields":["name","tags","privateNote"]}]}]}]}`),
	}}
	archive.omitLegacyTags()
	cat := publishEntities(t, entityCatalog(t, files), files, archive.sections)
	if cat.HasRecordObject("Tag") || !archive.tags.field("Contact", "tags") || archive.tags.field("Contact", "privateNote") {
		t.Fatal("tag fields should be omitted independently of other hidden fields")
	}
	plan := RestorePlan{Sections: archive.sections, tags: archive.tags}
	result, err := plan.ConvertPresentation(cat)
	if err != nil || len(result.Preferences) != 1 || len(result.WarningDetails) != 1 || result.WarningDetails[0].Count != 1 {
		t.Fatal(err, result.WarningDetails)
	}
	requireLayoutWarning(t, result, "legacy_placement_field", WarningLocation{Object: "Contact", Section: "list", Field: "privateNote", Setting: "columns"})
	var view struct {
		Tabs map[string]struct{ Columns []struct{ Field string } }
	}
	if err := json.Unmarshal(result.Preferences[0].Values["recordViews.Contact"], &view); err != nil {
		t.Fatal(err)
	}
	if columns := view.Tabs["table"].Columns; len(columns) != 1 || columns[0].Field != "name" {
		t.Fatal(columns)
	}
}

func TestLegacyMobileLayouts(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	const desktop = `{"entity":"Task","kind":"create","formatVersion":2,
		"blocks":[{"rows":[{"columns":[{"fields":["name","dueAt","status"]}]}]}]}`
	for _, test := range []struct {
		fields   string
		desktop  bool
		want     []string
		warnings []string
	}{
		{`["dueAt","name","rollUpDueDate","status"]`, true, []string{"deadline", "status"}, nil},
		{`["status","dueAt"]`, true, []string{"deadline", "status"}, []string{"legacy_layout_mobile"}},
		{`["status","dueAt"]`, false, []string{"status", "deadline"}, nil},
	} {
		sections := map[string][]byte{"layout:Task:mobile_create": []byte(`{"entity":"Task","kind":"mobile_create","formatVersion":2,"fields":` + test.fields + `}`)}
		if test.desktop {
			sections["layout:Task:create"] = []byte(desktop)
		}
		result, err := ConvertPresentation(cat, sections)
		if err != nil || !slices.Equal(result.Warnings, test.warnings) || len(result.Layouts) != 1 ||
			result.Layouts[0].Kind != "create" || !slices.Equal(result.Layouts[0].Layout.Fields, test.want) {
			t.Fatal(test, err, result.Warnings, result.Layouts)
		}
	}
}

func TestLegacyTaskTemplates(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	for _, test := range []struct {
		scope    string
		warnings []string
		fields   []string
	}{
		{"all", nil, []string{"deadline"}},
		{"inbox", nil, []string{}},
		{"board:missing", []string{"legacy_layout_task_scope"}, []string{}},
	} {
		doc := []byte(`{"entity":"Task","kind":"detail","formatVersion":5,
			"taskFieldScopes":{"dueAt":"` + test.scope + `"},
			"main":{"kind":"group","children":[{"kind":"field","field":"name"},{"kind":"field","field":"rollUpDueDate"}]},
			"taskListTemplates":{"inbox":[{"kind":"field","id":"due","field":"dueAt","labelWidth":112}]},
			"tabs":[{"id":"summary"}],"cardTabs":[{"id":"first","sectionIds":["summary"]}]}`)
		result, err := ConvertPresentation(cat, map[string][]byte{"layout:Task:detail": doc})
		count := 2
		if test.scope == "inbox" {
			count = 4
		}
		if err != nil || !slices.Equal(result.Warnings, test.warnings) || len(result.Layouts) != count {
			t.Fatal(test.scope, err, result.Warnings, len(result.Layouts))
		}
		for _, layout := range result.Layouts {
			expected := test.fields
			if strings.HasSuffix(layout.Kind, "Inbox") {
				expected = []string{"deadline"}
			}
			if !slices.Equal(layout.Layout.Fields, expected) {
				t.Fatal(test.scope, layout.Kind, layout.Layout.Fields)
			}
			if len(expected) != 0 && relationGroups(t, layout, 2)[0].Settings["deadline"].LabelWidth != 112 {
				t.Fatal("lost placement inherited from a task template")
			}
		}
	}
}

func TestLegacyTaskTemplateVariants(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{
		"definition/objects/Batch.json": {Data: []byte(`{"fields":{"name":{"type":"short_text"}}}`)},
	})
	list := records.NewID()
	doc := []byte(`{"entity":"Task","kind":"detail","formatVersion":5,
		"taskFieldScopes":{"priority":"list:` + list + `","allDay":"crm:Batch","assignee":"all"},
		"main":{"kind":"group","children":[{"kind":"field","field":"assignee"},{"kind":"field","field":"dueAt","y":2}]},
		"taskListTemplates":{"list:` + list + `":[{"kind":"field","field":"priority","labelWidth":112}],
			"inbox":[{"kind":"field","field":"contexts"}]},
		"tabs":[{"id":"summary","widgets":[{"kind":"field","field":"allDay"}]}],
		"cardTabs":[{"id":"first","sectionIds":["summary"]}],
		"fullLayout":{"main":{"kind":"group","children":[{"kind":"field","field":"duration"}]},
			"tabs":[{"id":"info"}],"cardTabs":[{"id":"second","sectionIds":["info"]}]}}`)
	result, err := ConvertPresentation(cat, map[string][]byte{"layout:Task:detail": doc})
	if err != nil || len(result.Layouts) != 5 || len(result.Warnings) != 0 {
		t.Fatal(err, result.Warnings, len(result.Layouts))
	}
	want := map[string][]string{
		"compact": {"assignee", "deadline"}, "detail": {"duration"},
		tasks.LayoutKey("compact", "list:"+list): {"priority", "assignee"},
		tasks.LayoutKey("compact", "crm:Batch"):  {"assignee", "deadline", "allDay"},
		"compactInbox":                           {"assignee"},
	}
	for _, layout := range result.Layouts {
		fields, ok := want[layout.Kind]
		if !ok || !slices.Equal(fields, layout.Layout.Fields) || strings.Contains(string(layout.Layout.Content), list) ||
			strings.Contains(string(layout.Layout.Content), `"widget":"taskContexts"`) != (layout.Kind == "compactInbox") {
			t.Fatal(layout.Kind, layout.Layout.Fields, string(layout.Layout.Content))
		}
		delete(want, layout.Kind)
	}
}

func TestLegacyLayoutBookingAccess(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	for _, object := range []string{"Performer", "PlanningResource"} {
		doc := []byte(`{"entity":"` + object + `","kind":"detail","formatVersion":5,
			"tabs":[{"id":"summary","widgets":[{"kind":"field","field":"name"}]}],
			"cardTabs":[{"id":"first","sectionIds":["summary"],"services":["bookingAccess"]}]}`)
		result, err := ConvertPresentation(cat, map[string][]byte{"layout:" + object + ":detail": doc})
		if err != nil || len(result.Warnings) != 0 || len(result.Layouts) != 2 {
			t.Fatal(object, err, result.Warnings)
		}
		for _, layout := range result.Layouts {
			if layout.Object != "PlanningResource" || !slices.Equal(layout.Layout.Fields, []string{"allBookingUsers", "bookingUsers", "allManagers", "managers"}) {
				t.Fatal(object, layout.Layout.Fields)
			}
		}
	}
}

func TestLegacyLayoutWidgetWarnings(t *testing.T) {
	cat := entityCatalog(t, fstest.MapFS{})
	doc := []byte(`{"entity":"Task","kind":"detail","formatVersion":5,
		"tabs":[{"id":"summary","titleKey":"unknown","widgets":[
			{"kind":"field","field":"name"},
			{"kind":"field","field":"requestedPerformers"},
			{"kind":"field","field":"requestedResources"},
			{"kind":"relation","field":"lists","view":{"views":["table"]}},
			{"kind":"analytics","analytics":{"type":"metric","objectKey":"Task"}},
			{"kind":"other"}]}],
		"cardTabs":[{"id":"empty","title":"Empty","services":["bookingAccess","resourceLoad"]},
			{"id":"first","sectionIds":["summary"],"services":["resources","other"]}],"startCardTab":"empty"}`)
	result, err := ConvertPresentation(cat, map[string][]byte{"layout:Task:detail": doc})
	want := []string{"legacy_layout_analytics", "legacy_layout_relation", "legacy_layout_service", "legacy_layout_title", "legacy_layout_widget"}
	if err != nil || !slices.Equal(result.Warnings, want) || len(result.Layouts) != 2 {
		t.Fatal(err, result.Warnings)
	}
	requireLayoutWarning(t, result, "legacy_layout_relation", WarningLocation{Object: "Task", Field: "lists", Section: "detail", Setting: "view"})
	requireLayoutWarning(t, result, "legacy_layout_analytics", WarningLocation{Object: "Task", Section: "detail", Setting: "analytics"})
	for _, layout := range result.Layouts {
		var tabs []cardTab
		if err := json.Unmarshal(layout.Layout.Content, &tabs); err != nil || len(tabs) != 2 || !tabs[0].Start ||
			tabs[0].Title != "Empty" || len(tabs[0].Groups) != 1 || tabs[0].Groups[0].Rows == nil ||
			!slices.Equal(layout.Layout.Fields, []string{"requestedPerformers", "requestedResources", "list"}) ||
			len(tabs[1].Groups) < 2 || tabs[1].Groups[len(tabs[1].Groups)-1].Widget != "resources" {
			t.Fatal(err, tabs, layout.Layout.Fields)
		}
	}
}
