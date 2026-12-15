package postgres

import (
	"encoding/json"
	"strings"
	"testing"

	"mpcrm/internal/core/records"
)

func TestResourceCategoryQueries(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, nil)
	category := func(name string) records.Row {
		return fCreate(t, repo, p, "ResourceSection", map[string]any{
			"name": name, "kind": "person", "requiresPresence": false,
		})
	}
	role := func(section records.Row) records.Row {
		return fCreate(t, repo, p, "PlanningResource", map[string]any{
			"name": "Engineer", "kind": "person", "contactId": p.SubjectID, "timeZone": "UTC", "capacity": 1, "sectionId": section.ID,
		})
	}
	section := category("Audio")
	other := role(category("Video"))
	// ResourceCategoryView uses one 50-row page for list, timeline and calendar.
	for range 50 {
		role(section)
	}
	filter := json.RawMessage(`{"op":"has","field":"section","value":"` + section.ID + `"}`)
	page, err := repo.Query(ctx, p, "PlanningResource", records.Query{Limit: 50, Filter: filter})
	if err != nil || len(page.Items) != 50 || page.NextCursor != "" {
		t.Fatalf("category query: got %d resources, cursor %q, err %v", len(page.Items), page.NextCursor, err)
	}
	var roles []string
	for _, row := range page.Items {
		if row.ID == other.ID || row.Values["sectionId"] != section.ID || !row.RelationAccess["section"].CanOpen {
			t.Fatalf("unexpected resource projection: %+v", row)
		}
		roles = append(roles, `{"op":"has","field":"requestedPerformers","value":"`+row.ID+`"}`)
	}
	add := func(person records.Row, start, end string) records.Row {
		return fCreate(t, repo, p, "Task", map[string]any{"name": "Mix", "start": start, "end": end,
			"requestedPerformers": []any{map[string]any{"id": person.ID}},
		})
	}
	const begin, finish = "2026-03-01T10:00:00Z", "2026-03-01T11:00:00Z"
	last := page.Items[len(page.Items)-1]
	want := add(last, begin, finish)
	add(other, begin, finish)
	add(last, "2026-03-01T09:00:00Z", begin)
	add(last, finish, "2026-03-01T12:00:00Z")
	filter = json.RawMessage(`{"op":"and","args":[{"op":"or","args":[` + strings.Join(roles, ",") + `]},
		{"op":"lt","field":"start","value":"` + finish + `"},{"op":"gt","field":"end","value":"` + begin + `"}]}`)
	tasks, err := repo.Query(ctx, p, "Task", records.Query{Limit: 200, Filter: filter})
	if err != nil || len(tasks.Items) != 1 || tasks.Items[0].ID != want.ID {
		t.Fatalf("task interval: got %+v, err %v", tasks, err)
	}
	people, _ := tasks.Items[0].Values["requestedPerformers"].([]any)
	if len(people) != 1 {
		t.Fatalf("missing role projection: %+v", tasks.Items[0])
	}
	person, _ := people[0].(map[string]any)
	if person["id"] != last.ID || person["canOpen"] != true {
		t.Fatalf("unexpected role projection: %+v", people)
	}
}
