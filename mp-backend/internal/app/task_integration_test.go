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
