package app

import (
	"testing"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
)

func testTaskPlanReplay(t *testing.T, web, public recordHTTPFixture) {
	web.T, public.T = t, t
	web.idempotencyKey, public.idempotencyKey = "", ""
	type body = map[string]any
	public.call("POST", "/api/v1/tasks/query", body{"scope": "all"}, 404, nil)
	var task records.Row
	web.call("POST", web.recordsPath("Task"), body{"values": body{"name": "Prepare"}}, 201, &task)
	const endpoint = "/api/web/tasks/"
	proposal := body{"changes": []body{{"id": task.ID, "version": task.Version, "values": body{"name": "Deliver"}}}}
	var page tasks.Page
	web.call("POST", endpoint+"preview", proposal, 200, &page)
	if len(page.Items) != 1 || page.Items[0].Values["name"] != "Deliver" || web.get("Task", task.ID).Version != task.Version {
		t.Fatal("preview was not isolated", page)
	}
	web.call("POST", endpoint+"apply", proposal, 400, nil)
	repeated := web
	repeated.idempotencyKey = records.NewID()
	for range 2 {
		var result tasks.Page
		repeated.call("POST", endpoint+"apply", proposal, 200, &result)
		if len(result.Items) != 1 || result.Items[0].ID != task.ID || result.Items[0].Version != task.Version+1 || result.Items[0].Values["name"] != "Deliver" {
			t.Fatal("unexpected mutation receipt", result)
		}
	}
	if current := web.get("Task", task.ID); current.Version != task.Version+1 || current.Values["name"] != "Deliver" {
		t.Fatal(current)
	}
	web.call("POST", endpoint+"query", body{"scope": "all"}, 200, &page)
	if len(page.Items) != 1 || page.Items[0].ID != task.ID {
		t.Fatal("missing visible task", page)
	}
}

func testTaskTitleSearch(t *testing.T, web, public recordHTTPFixture) {
	web.T, public.T = t, t
	web.idempotencyKey, public.idempotencyKey = "", ""
	type body = map[string]any
	var task, team records.Row
	web.call("POST", web.recordsPath("Team"), body{"values": body{"name": "Delivery team"}}, 201, &team)
	web.call("POST", web.recordsPath("Task"), body{"values": body{"name": "Confirm delivery"}}, 201, &task)
	query := body{"search": "eLiVeRy"}
	var browser, integration records.SearchPage
	web.call("POST", "/api/web/search", query, 200, &browser)
	if len(browser.Items) != 2 || browser.Items[0].Object != "Task" || browser.Items[0].Row.ID != task.ID ||
		browser.Items[1].Object != "Team" || browser.Items[1].Row.ID != team.ID {
		t.Fatal("browser search across tasks and CRM records", browser)
	}
	for group, object := range map[string]string{"tasks": "Task", "records": "Team", "all": "Task"} {
		table := body{"search": "delivery", "group": group, "limit": 1}
		var page struct {
			Items  []records.SearchItem
			Totals struct{ Records, Tasks int }
		}
		web.call("POST", "/api/web/search", table, 200, &page)
		if len(page.Items) != 1 || page.Items[0].Object != object || page.Totals.Records != 1 || page.Totals.Tasks != 1 ||
			group != "all" && page.Items[0].Row.Values["updatedAt"] == nil {
			t.Fatal("browser search groups", group, page)
		}
		public.call("POST", "/api/v1/search", table, 400, nil)
	}
	var empty records.SearchPage
	web.call("POST", "/api/web/search", body{"group": "records", "search": "delivery", "object": "Team", "offset": 1}, 200, &empty)
	if len(empty.Items) != 0 || empty.Totals == nil || empty.Totals.Records != 1 || empty.Totals.Tasks != 1 {
		t.Fatal("missing counts at the end of the filtered group", empty)
	}
	// Both transports can open the task, but only the browser includes
	// service-only tasks alongside the regular object in title searches.
	for _, client := range []recordHTTPFixture{web, public} {
		if row := client.get("Task", task.ID); row.Values["name"] != "Confirm delivery" {
			t.Fatal("missing task title", row)
		}
	}
	public.call("POST", "/api/v1/search", query, 200, &integration)
	if len(integration.Items) != 1 || integration.Items[0].Row.ID != team.ID {
		t.Fatal("unexpected v1 title results", integration)
	}
}

func testTaskCompletion(t *testing.T, web, other recordHTTPFixture) {
	web.T, other.T = t, t
	web.idempotencyKey, other.idempotencyKey = "", ""
	type body = map[string]any
	const endpoint = "/api/web/tasks/"
	create := func(fields body) records.Row {
		t.Helper()
		var task records.Row
		web.call("POST", web.recordsPath("Task"), body{"values": fields}, 201, &task)
		return task
	}
	parent := create(body{"name": "Publish report"})
	child := create(body{"name": "Proofread", "parentTaskId": parent.ID})
	parent = web.get("Task", parent.ID)
	var page tasks.Page
	web.call("POST", endpoint+"query", body{"scope": "openChildren", "id": parent.ID, "fields": []string{"name"}}, 200, &page)
	if len(page.Items) != 1 || page.Items[0].ID != child.ID || page.Items[0].Values["name"] != "Proofread" {
		t.Fatal("navigation targets", page)
	}
	edit := func(status string) body {
		return body{"changes": []body{{"id": parent.ID, "version": parent.Version, "values": body{"status": status}}}}
	}
	blocked := func(api recordHTTPFixture, op, status string) {
		t.Helper()
		var result struct{ Issues []records.FieldError }
		api.call("POST", endpoint+op, edit(status), 400, &result)
		if len(result.Issues) != 1 || result.Issues[0].Code != "task_parent" {
			t.Fatal(op, status, result)
		}
	}
	for _, status := range []string{"completed", "cancelled"} {
		blocked(web, "preview", status)
	}
	setChild := func(status string) {
		t.Helper()
		other.call("PATCH", other.recordsPath("Task")+"/"+child.ID, body{"version": child.Version, "values": body{"status": status}}, 200, &child)
	}
	setChild("completed")
	web.call("POST", endpoint+"preview", edit("completed"), 200, nil)
	// Another edit can invalidate this proposal without changing the parent version.
	setChild("open")
	writer := web
	writer.idempotencyKey = records.NewID()
	blocked(writer, "apply", "completed")
	if current := web.get("Task", parent.ID); current.Version != parent.Version || current.Values["status"] != "open" {
		t.Fatal("failed proposal changed parent", current)
	}
	setChild("cancelled")
	web.call("POST", endpoint+"preview", edit("completed"), 200, nil)
	writer.idempotencyKey = records.NewID()
	writer.call("POST", endpoint+"apply", edit("completed"), 200, nil)
	if current := web.get("Task", parent.ID); current.Values["status"] != "completed" {
		t.Fatal(current)
	}
}

func testTaskColumnPages(t *testing.T, web, other recordHTTPFixture) {
	web.T, other.T = t, t
	web.idempotencyKey, other.idempotencyKey = "", ""
	type body = map[string]any
	const endpoint = "/api/web/tasks/query"
	var list records.Row
	web.call("POST", web.recordsPath("TaskList"), body{"values": body{"name": "Editorial"}}, 201, &list)
	create := func(name, status string, position int) records.Row {
		t.Helper()
		var row records.Row
		web.call("POST", web.recordsPath("Task"), body{"values": body{
			"name": name, "status": status, "position": position, "listId": list.ID,
		}}, 201, &row)
		return row
	}
	first := create("Draft", "open", 10)
	last := create("Review", "open", 30)
	done := create("Publish", "completed", 20)
	query := body{"scope": "list", "id": list.ID, "fields": []string{"status", "position"}, "groupBy": "status", "limit": 1,
		"measure": body{"op": "sum", "field": "position"}}
	type board struct {
		Items   []records.Row
		Columns []struct {
			ID         string
			Total      int
			Aggregate  string
			NextOffset *int
		}
	}
	var initial board
	web.call("POST", endpoint, query, 200, &initial)
	if len(initial.Items) != 2 || initial.Items[0].ID != first.ID || initial.Items[1].ID != done.ID || len(initial.Columns) != 2 {
		t.Fatal("expected a prefix per column", initial)
	}
	for _, col := range initial.Columns {
		if col.ID == "open" && (col.Total != 2 || col.Aggregate != "40" || col.NextOffset == nil || *col.NextOffset != 1) ||
			col.ID == "completed" && (col.Total != 1 || col.Aggregate != "20" || col.NextOffset != nil) {
			t.Fatal("wrong column totals", col)
		}
	}
	// The search matches both Review and Publish. Only Review is open,
	// and it falls beyond the first unfiltered page of that column.
	query["search"] = "i"
	query["filter"] = body{"field": "status", "op": "eq", "value": "open"}
	var filtered board
	web.call("POST", endpoint, query, 200, &filtered)
	if len(filtered.Items) != 1 || filtered.Items[0].ID != last.ID || len(filtered.Columns) != 1 ||
		filtered.Columns[0].ID != "open" || filtered.Columns[0].Total != 1 || filtered.Columns[0].Aggregate != "30" || filtered.Columns[0].NextOffset != nil {
		t.Fatal("search and filter must narrow the list before counting and paging", filtered)
	}
	delete(query, "search")
	delete(query, "filter")
	query["column"], query["offset"] = "open", 1
	var next board
	web.call("POST", endpoint, query, 200, &next)
	if len(next.Items) != 1 || next.Items[0].ID != last.ID || len(next.Columns) != 1 || next.Columns[0].Total != 2 || next.Columns[0].Aggregate != "40" || next.Columns[0].NextOffset != nil {
		t.Fatal("expected only the rest of the open tasks", next)
	}
	other.call("PATCH", other.recordsPath("Task")+"/"+first.ID, body{"version": first.Version, "values": body{"status": "completed"}}, 200, nil)
	var changed board
	web.call("POST", endpoint, query, 200, &changed)
	if len(changed.Items) != 0 || len(changed.Columns) != 1 || changed.Columns[0].Total != 1 || changed.Columns[0].Aggregate != "30" {
		t.Fatal("the second session moved a task before the offset", changed)
	}
	query["groupBy"] = "name"
	web.call("POST", endpoint, query, 400, nil)
}
