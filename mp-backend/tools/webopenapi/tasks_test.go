package main

import (
	"os"
	"slices"
	"testing"
)

func TestTaskQueryWebContract(t *testing.T) {
	raw, err := os.ReadFile("../../internal/api/v1/openapi.json")
	if err != nil {
		t.Fatal(err)
	}
	doc, err := generate("https://crm.example", raw)
	if err != nil {
		t.Fatal(err)
	}
	schemas := doc["components"].(map[string]map[string]obj)["schemas"]
	for _, name := range []string{"CreateRecord", "UpdateRecord", "SaveDraft"} {
		option, _ := schemas[name]["properties"].(obj)["bookingBacklog"].(obj)
		if option["type"] != "boolean" {
			t.Error("missing backlog option", name)
		}
	}
	source := schemas["QuerySource"]["properties"].(obj)
	placement := schemas["TaskBoardPlacement"]
	if source["taskPlacement"].(obj)["$ref"] != "#/components/schemas/TaskBoardPlacement" ||
		placement["additionalProperties"] != false || placement["minProperties"] != 1 ||
		schemas["CreateTag"]["properties"].(obj)["taskPlacement"] != nil {
		t.Fatal("board placement must be restricted to the candidate query", source, placement)
	}
	for _, field := range []string{"listId", "parentTaskId", "taskTypeId", "taskContext"} {
		if placement["properties"].(obj)[field] == nil {
			t.Error("missing board placement field", field)
		}
	}
	query, page := schemas["TaskQuery"], schemas["TaskPage"]
	scopes := query["properties"].(obj)["scope"].(obj)["enum"].([]string)
	if !slices.Contains(scopes, "unassigned") {
		t.Fatal("missing unassigned task filter", scopes)
	}
	if !slices.Contains(scopes, "card") || !slices.Contains(scopes, "context") || !slices.Contains(scopes, "subtree") {
		t.Fatal("card membership and raw context links require separate queries", scopes)
	}
	if !slices.Contains(scopes, "openChildren") || !slices.Contains(scopes, "openPredecessors") {
		t.Fatal("missing task blocker query scopes", scopes)
	}
	context := schemas["TaskContextPage"]
	if context["properties"].(obj)["scope"].(obj)["type"] != "string" || slices.Contains(context["required"].([]string), "scope") {
		t.Error("workspace scope must be optional for unreadable task placements", context)
	}
	paths := query["properties"].(obj)["relatedFields"].(obj)
	if paths["$ref"] != "#/components/schemas/RelatedFields" || slices.Contains(query["required"].([]string), "relatedFields") {
		t.Error("task projections must accept the shared optional related display paths", query)
	}
	for _, flag := range []string{"includeTotal", "deadlineWeek", "treeSections"} {
		include := query["properties"].(obj)[flag].(obj)
		if include["type"] != "boolean" || include["default"] != false || slices.Contains(query["required"].([]string), flag) {
			t.Error("task query flag must be opt-in", flag, query)
		}
	}
	for _, key := range []string{"groupBy", "column", "filter", "search", "sort"} {
		if query["properties"].(obj)[key] == nil || slices.Contains(query["required"].([]string), key) {
			t.Errorf("missing optional task board selector %s", key)
		}
	}
	if page["properties"].(obj)["columns"] == nil || page["properties"].(obj)["acl"] == nil {
		t.Error("missing column counts, continuations or access revision")
	}
	sections, _ := page["properties"].(obj)["treeSections"].(obj)
	if sections["type"] != "object" || sections["additionalProperties"].(obj)["type"] != "boolean" {
		t.Error("missing task section hints", sections)
	}
	total := page["properties"].(obj)["total"].(obj)
	if total["type"] != "integer" || total["minimum"] != 0 || slices.Contains(page["required"].([]string), "total") {
		t.Error("task total must be optional and permit zero", page)
	}
}
