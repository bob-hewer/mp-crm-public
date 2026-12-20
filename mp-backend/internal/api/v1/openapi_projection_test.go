package v1

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"testing"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/pipelines"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
	"mpcrm/internal/iam"
)

func TestOpenAPIProjectionCoversPlatform(t *testing.T) {
	deal := integrations.Object{
		ObjectActions: records.ObjectActions{Object: "Deal", Actions: []string{"read", "create", "update", "assign", "relate", "delete", "archive", "restore", "purge"}},
		Fields: map[string]integrations.Field{
			"name":  {Type: "short_text", Create: true, Update: true, Attributes: []records.AttributeDescription{{Key: "name", Kind: "text", Role: "value"}}},
			"tags":  {Type: "multi_enum", Multiple: true, Create: true, Update: true, Attributes: []records.AttributeDescription{{Key: "tags", Kind: "text", Role: "value"}}},
			"stage": {Type: "short_text", Create: true, Attributes: []records.AttributeDescription{{Key: "stage", Kind: "text", Role: "value"}}},
			"photo": {Type: "image", Update: true, Attributes: []records.AttributeDescription{{Key: "photo", Role: "value"}}},
			"payer": {Type: "relation", Relation: "one", Compound: true,
				Attributes: []records.AttributeDescription{{Key: "payerName", Role: "name"}}},
			"contacts": {Type: "parents", Relation: "parents", Compound: true, Multiple: true, Targets: []string{"Contact"}, Update: true,
				Attributes: []records.AttributeDescription{{Key: "contactsIds", Role: "id"}, {Key: "contactsParentTypes", Role: "type"}, {Key: "contactsNames", Role: "name"}}},
		},
		Pipeline: "stage", Transitions: []pipelines.Action{{From: "draft", To: "won", Kind: "success"}}, Attach: true, Match: true, UniqueKeys: [][]string{{"name"}},
		ReadFeed: true, Comment: true,
	}
	contact := integrations.Object{ObjectActions: records.ObjectActions{Object: "Contact", Actions: []string{"read"}}}
	c := integrations.Catalog{
		Revision: "revision", RecordRead: true, RecordWrite: true, Objects: []integrations.Object{deal, contact},
		Storage: map[string][]string{"read": {"files"}, "write": {"files", "logs"}},
		Actions: []workflows.Action{{Key: "close", Scope: "record", Object: "Deal", Parameters: workflows.Parameters{"reasons": {Kind: "text[]", Required: true}}}},
		Hooks:   []string{"received"},
	}
	spec, err := projectOpenAPI(c)
	if err != nil {
		t.Fatal(err)
	}
	if spec["openapi"] != "3.1.0" || spec["x-mpcrm-revision"] != "revision" {
		t.Fatal("wrong API version or publication")
	}
	projected := checkProjectedOperations(t, spec)
	for path, group := range objectAt(t, openAPI(t), "paths") {
		for method, raw := range group.(apiMap) {
			id := raw.(apiMap)["operationId"].(string)
			if !projected[id] {
				t.Errorf("missing visibility decision for %s %s (%s)", method, path, id)
			}
		}
	}
	paths := objectAt(t, spec, "paths")
	unlinked := objectAt(t, paths, "/api/v1/records/Deal/{id}/relations/{field}/{targetObject}/{targetId}", "delete", "responses", "200")
	if objectAt(t, unlinked, "content", "application/json", "schema")["$ref"] != "#/components/schemas/Record_Deal" ||
		objectAt(t, unlinked, "headers", "Preference-Applied", "schema")["const"] != "return=representation" {
		t.Fatal("unlink must describe the projected source record and applied preference")
	}
	if objectAt(t, paths, "/api/v1/records/Contact")["post"] != nil || paths["/api/v1/records/Contact/{id}/transition"] != nil || paths["/api/v1/storage/logs/{id}"] != nil {
		t.Fatal("ungranted operation")
	}
	if ref := objectAt(t, paths, "/api/v1/records/Contact/{id}", "get", "responses", "200", "content", "application/json", "schema")["$ref"]; ref != "#/components/schemas/Record_Contact" {
		t.Fatalf("wrong response schema %v", ref)
	}
	schemas := objectAt(t, spec, "components", "schemas")
	if schemas["CreateRecord_Contact"] != nil || schemas["UpdateRecord_Contact"] != nil {
		t.Fatal("ungranted command schema")
	}
	if objectAt(t, schemas, "Record_Deal", "properties", "relatedValues")["$ref"] != "#/components/schemas/RelatedValues" {
		t.Error("missing related values on specialized records")
	}
	for _, suffix := range []string{"/{id}", "/schema"} {
		params := objectAt(t, paths, "/api/v1/records/Deal"+suffix, "get")["parameters"].([]any)
		if !slices.ContainsFunc(params, func(p any) bool { return p.(apiMap)["$ref"] == "#/components/parameters/RelatedFields" }) {
			t.Errorf("missing related fields on %s", suffix)
		}
	}
	create := objectAt(t, schemas, "CreateRecordValues_Deal", "properties")
	update := objectAt(t, schemas, "UpdateRecordValues_Deal", "properties")
	for _, path := range []string{"/{id}/lifecycle-preview", "/trash/{id}/restore"} {
		body := objectAt(t, paths, "/api/v1/records/Deal"+path, "post", "requestBody", "content", "application/json", "schema")
		values := objectAt(t, body, "properties", "values", "properties")
		if values["name"] == nil || values["photo"] == nil || values["contacts"] != nil || values["stage"] != nil {
			t.Fatalf("restore input projection for %s: %v", path, values)
		}
	}
	if create["name"] == nil || create["stage"] == nil || create["photo"] != nil || update["stage"] != nil || update["photo"] == nil {
		t.Fatal("field permissions not reflected in command bodies")
	}
	values := objectAt(t, schemas, "RecordValues_Deal", "properties")
	if objectAt(t, values, "tags")["type"] != "array" || objectAt(t, values, "tags", "items")["$ref"] != "#/components/schemas/PublicTagName" {
		t.Fatal("tags must read as an array of names")
	}
	for _, command := range []apiMap{create, update} {
		options := objectAt(t, command, "tags")["oneOf"].([]any)
		if len(options) != 3 || options[0].(apiMap)["$ref"] != "#/components/schemas/PublicTagName" ||
			options[1].(apiMap)["type"] != "array" || objectAt(t, options[1].(apiMap), "items")["$ref"] != "#/components/schemas/PublicTagName" ||
			options[2].(apiMap)["type"] != "null" {
			t.Fatal("expected a name, an array of names or null", options)
		}
	}
	field := objectAt(t, schemas, "RecordSchema", "properties")
	if objectAt(t, field, "fields", "properties", "tags")["$ref"] != "#/components/schemas/PublicTagField" ||
		objectAt(t, field, "relatedFields", "patternProperties", `\.tags$`)["$ref"] != "#/components/schemas/PublicTagField" ||
		objectAt(t, schemas, "PublicTagField", "properties", "settings", "properties", "options", "items", "properties", "key")["$ref"] != "#/components/schemas/PublicTagName" ||
		objectAt(t, schemas, "RecordFieldDescription", "properties", "settings", "properties", "options", "items")["$ref"] != "#/components/schemas/RecordOption" {
		t.Fatal("only tag options should use names as keys")
	}
	items := objectAt(t, values, "contacts", "items")
	read := objectAt(t, items, "properties")
	member := objectAt(t, update, "contacts")["anyOf"].([]any)[0].(apiMap)
	write := objectAt(t, member, "items", "properties")
	if read["name"] == nil || write["name"] != nil || !reflect.DeepEqual(objectAt(t, write, "parentType")["enum"], []string{"Contact"}) {
		t.Fatal("relation read and write shapes")
	}
	for _, image := range []string{"avatar", "cover"} {
		if objectAt(t, read, image)["$ref"] != "#/components/schemas/ImageVariant" || write[image] != nil {
			t.Errorf("%s descriptors belong only in the relation response", image)
		}
	}
	open := objectAt(t, read, "canOpen")
	if open["type"] != "boolean" || open["readOnly"] != true || !reflect.DeepEqual(items["required"], []string{"canOpen"}) || write["canOpen"] != nil {
		t.Fatal("only response items carry navigation hints", read, write)
	}
	for _, name := range []string{"Record_Deal", "TrashedRow_Deal"} {
		if objectAt(t, schemas, name, "properties", "relationAccess")["$ref"] != "#/components/schemas/RelationAccess" {
			t.Fatalf("missing single-link access in %s", name)
		}
	}
	if objectAt(t, values, "payerName")["readOnly"] != true || values["payerId"] != nil || update["payerName"] != nil {
		t.Fatal("expected a display-only relation", values)
	}
	relation := objectAt(t, paths, "/api/v1/records/Deal/{id}/relations/{field}")
	for method, want := range map[string][]string{"get": {"contacts", "payer"}, "put": {"contacts"}, "delete": {"contacts"}} {
		params := objectAt(t, relation, method)["parameters"].([]any)
		var fields any
		for _, raw := range params {
			p := raw.(apiMap)
			if p["name"] == "field" {
				fields = objectAt(t, p, "schema")["enum"]
			}
		}
		if !reflect.DeepEqual(fields, want) {
			t.Errorf("%s relation fields %v, want %v", method, fields, want)
		}
	}
	if !reflect.DeepEqual(objectAt(t, schemas, "TransitionCommand_Deal", "properties", "to")["enum"], []string{"won"}) {
		t.Fatal("transition destinations")
	}
	upsert := objectAt(t, paths, "/api/v1/records/Deal/upsert", "post", "requestBody", "content", "application/json", "schema", "properties", "values")
	if !reflect.DeepEqual(upsert["x-mpcrm-unique-keys"], deal.UniqueKeys) {
		t.Fatal("missing visible match keys")
	}
	action := objectAt(t, paths, "/api/v1/actions/close/run", "post")
	input := objectAt(t, action, "requestBody", "content", "application/json", "schema")
	if !reflect.DeepEqual(input["required"], []string{"values", "id"}) || objectAt(t, input, "properties", "values", "properties", "reasons", "items")["type"] != "string" {
		t.Fatal("workflow inputs")
	}
	for _, op := range []apiMap{action, objectAt(t, paths, "/api/v1/webhooks/received", "post")} {
		if !reflect.DeepEqual(op["parameters"], []any{apiMap{"$ref": "#/components/parameters/WorkflowRequestKey"}}) {
			t.Fatalf("missing required workflow idempotency header %v", op["parameters"])
		}
	}
}

func TestOpenAPICommentDiscovery(t *testing.T) {
	const path = "/api/v1/records/Note/{id}/comments"
	for _, tc := range []struct {
		name                 string
		feed, comment, write bool
		get, post            bool
	}{
		{"no feed grant", false, true, true, false, false},
		{"read-only key", true, true, false, true, false},
		{"no comment grant", true, false, true, true, false},
		{"comment without record update", true, true, true, true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			note := integrations.Object{
				ObjectActions: records.ObjectActions{Object: "Note", Actions: []string{"read"}},
				ReadFeed:      tc.feed, Comment: tc.comment,
			}
			doc, err := projectOpenAPI(integrations.Catalog{RecordRead: true, RecordWrite: tc.write, Objects: []integrations.Object{note}})
			if err != nil {
				t.Fatal(err)
			}
			group, _ := objectAt(t, doc, "paths")[path].(apiMap)
			schemas := objectAt(t, doc, "components", "schemas")
			item, _ := objectAt(t, doc, "paths")[path+"/{commentId}"].(apiMap)
			if (item["patch"] != nil) != tc.post || (item["delete"] != nil) != tc.post || (schemas["CommentEdit"] != nil) != tc.post {
				t.Fatal("unexpected comment mutation rights", item)
			}
			if (group["get"] != nil) != tc.get || (schemas["CommentPage"] != nil) != tc.get ||
				(group["post"] != nil) != tc.post || (schemas["CommentInput"] != nil) != tc.post {
				t.Fatal("unexpected comment operations or schemas", group)
			}
		})
	}
}

func TestOpenAPIWorkflowParameterConstraints(t *testing.T) {
	action := workflows.Action{Key: "batch", Object: "Note", Scope: "object", Parameters: workflows.Parameters{
		"emails":   {Kind: "text[]", Component: "multi_email", Required: true},
		"deadline": {Kind: "integer", Component: "duration"},
		"items": {Kind: "json[]", Required: true, Columns: workflows.Parameters{
			"kind":    {Kind: "text", Required: true, Options: []string{"cash", "card"}},
			"owner":   {Kind: "uuid", Required: true, Target: "Note"},
			"cost":    {Kind: "json", Required: true, Component: "currency"},
			"details": {Kind: "json", Required: true, Component: "rich_text"},
		}},
	}}
	doc, err := projectOpenAPI(integrations.Catalog{RecordRead: true, RecordWrite: true, Actions: []workflows.Action{action}})
	if err != nil {
		t.Fatal(err)
	}
	if objectAt(t, doc, "components", "schemas", "Document")["type"] != "object" {
		t.Fatal("missing rich text schema")
	}
	for _, path := range []string{"preview", "run"} {
		values := objectAt(t, doc, "paths", "/api/v1/actions/batch/"+path, "post", "requestBody", "content", "application/json", "schema", "properties", "values")
		if !reflect.DeepEqual(values["required"], []string{"emails", "items"}) {
			t.Fatal(values)
		}
		emails := objectAt(t, values, "properties", "emails")
		if emails["minItems"] != 1 || objectAt(t, emails, "items")["format"] != "email" {
			t.Fatal(emails)
		}
		deadline := objectAt(t, values, "properties", "deadline")["anyOf"].([]any)
		if deadline[0].(apiMap)["maximum"] != records.EditorValidation().Limits.Duration.Max || deadline[1].(apiMap)["type"] != "null" {
			t.Fatal(deadline)
		}
		items := objectAt(t, values, "properties", "items")
		row := objectAt(t, items, "items")
		if items["minItems"] != 1 || items["maxItems"] != workflows.MaxIterations || row["additionalProperties"] != false || !reflect.DeepEqual(row["required"], []string{"cost", "details", "kind", "owner"}) {
			t.Fatal(items)
		}
		fields := objectAt(t, row, "properties")
		if !reflect.DeepEqual(objectAt(t, fields, "kind")["enum"], []string{"cash", "card"}) ||
			!reflect.DeepEqual(objectAt(t, fields, "owner")["x-mpcrm-targets"], []string{"Note"}) ||
			objectAt(t, fields, "details")["$ref"] != "#/components/schemas/Document" ||
			!reflect.DeepEqual(objectAt(t, fields, "cost")["required"], []string{"value", "currency"}) ||
			objectAt(t, fields, "cost", "properties", "value")["type"] != "string" {
			t.Fatal(fields)
		}
	}
}

func checkProjectedOperations(t *testing.T, spec apiMap) map[string]bool {
	t.Helper()
	params := regexp.MustCompile(`\{([^}]+)\}`)
	seen, platform := map[string]bool{}, map[string]bool{}
	for path, group := range objectAt(t, spec, "paths") {
		for method, raw := range group.(apiMap) {
			op := raw.(apiMap)
			id, _ := op["operationId"].(string)
			if id == "" || seen[id] {
				t.Errorf("%s %s invalid or repeated operationId %q", method, path, id)
			}
			seen[id] = true
			base, _, _ := strings.Cut(id, "_")
			platform[base] = true
			for _, status := range []string{"401", "503"} {
				objectAt(t, op, "responses", status)
			}
			wanted := map[string]bool{}
			for _, match := range params.FindAllStringSubmatch(path, -1) {
				wanted[match[1]] = true
			}
			parameters, _ := op["parameters"].([]any)
			for _, v := range parameters {
				p := v.(apiMap)
				if ref, ok := p["$ref"].(string); ok {
					p = objectAt(t, spec, strings.Split(strings.TrimPrefix(ref, "#/"), "/")...)
				}
				if p["in"] == "path" {
					name := p["name"].(string)
					if !wanted[name] || p["required"] != true {
						t.Errorf("%s unexpected path parameter %q", id, name)
					}
					delete(wanted, name)
				}
			}
			if len(wanted) != 0 {
				t.Errorf("%s omitted parameters %v", id, wanted)
			}
		}
	}
	// Check the serialized contract too, including typed extension values.
	wire, err := json.Marshal(spec)
	if err != nil {
		t.Fatal(err)
	}
	var data apiMap
	if err := json.Unmarshal(wire, &data); err != nil {
		t.Fatal(err)
	}
	walkAPI(data, func(obj apiMap) {
		if ref, ok := obj["$ref"].(string); ok {
			objectAt(t, data, strings.Split(strings.TrimPrefix(ref, "#/"), "/")...)
		}
	})
	return platform
}

type catalogFailure struct {
	records.Repository
	err error
}

func (f catalogFailure) IntegrationCatalog(context.Context, iam.Principal) (integrations.Catalog, error) {
	return integrations.Catalog{}, f.err
}
func TestOpenAPIDiscoveryFailures(t *testing.T) {
	keys := keyDecision(iam.Principal{SubjectID: "owner", KeyID: "key"}, nil)
	for _, tc := range []struct {
		method, token string
		err           error
		status        int
		code          string
	}{
		{"GET", "", nil, 401, "UNAUTHORIZED"},
		{"POST", "Bearer key", nil, 405, "METHOD_NOT_ALLOWED"},
		{"GET", "Bearer key", iam.ErrInvalidCredential, 401, "UNAUTHORIZED"},
		{"GET", "Bearer key", records.ErrForbidden, 403, "RECORD_FORBIDDEN"},
		{"GET", "Bearer key", errors.New("private details"), 503, "RECORDS_UNAVAILABLE"},
	} {
		h := NewRecordRouter(keys, &recordhttp.Handler{Repository: catalogFailure{err: tc.err}})
		res := call(t, h, tc.method, "/openapi.json", tc.token)
		var body errorResponse
		if res.Code != tc.status || json.Unmarshal(res.Body.Bytes(), &body) != nil || body.Error.Code != tc.code || strings.Contains(body.Error.Message, "private") || res.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("status %d response %s", res.Code, res.Body)
		}
	}
}

func TestOpenAPITaskListAssignments(t *testing.T) {
	list := integrations.Object{
		ObjectActions: records.ObjectActions{Object: "TaskList", Actions: []string{"read", "update", "relate"}},
		Fields:        map[string]integrations.Field{"sharingEnabled": {Type: "boolean", Update: true}},
	}
	task := integrations.Object{
		ObjectActions: records.ObjectActions{Object: "Task", Actions: []string{"read", "create", "update"}},
		Fields:        map[string]integrations.Field{"assignee": {Type: "relation", Update: true}},
	}
	deal := integrations.Object{ObjectActions: records.ObjectActions{Object: "Deal", Actions: []string{"read", "create", "update"}}}
	catalog := integrations.Catalog{Revision: "revision", RecordRead: true, RecordWrite: true, Objects: []integrations.Object{list, task, deal}}
	spec, err := projectOpenAPI(catalog)
	if err != nil {
		t.Fatal(err)
	}
	choice := objectAt(t, spec, "components", "schemas", "UpdateRecord_TaskList", "properties", "assignmentResolution")
	if !reflect.DeepEqual(choice["required"], []any{"revision", "assigneeId"}) || choice["additionalProperties"] != false {
		t.Fatal("incomplete assignment choice", choice)
	}
	static := objectAt(t, openAPI(t), "components", "schemas")
	props := func(document apiMap, name string) apiMap { return objectAt(t, document, name, "properties") }
	update := props(static, "UpdateRecord")
	create := props(static, "CreateRecord")
	if !reflect.DeepEqual(choice, update["assignmentResolution"]) || create["assignmentResolution"] != nil || create["rebook"] != nil ||
		create["bookingBacklog"] == nil || update["bookingBacklog"] == nil || update["rebook"] == nil {
		t.Fatal("unexpected static task command fields", update, create)
	}
	confirmations := objectAt(t, choice, "properties", "rebookings")
	if objectAt(t, confirmations, "propertyNames")["$ref"] != "#/components/schemas/RecordId" ||
		objectAt(t, confirmations, "additionalProperties")["$ref"] != "#/components/schemas/TaskRebooking" ||
		confirmations["minProperties"] != float64(1) || choice["if"] == nil || choice["then"] == nil {
		t.Fatal("invalid list rebooking contract", confirmations)
	}
	schemas := objectAt(t, spec, "components", "schemas")
	for _, name := range []string{"CreateRecord_Task", "UpdateRecord_Task", "UpdateRecord_TaskList", "CreateRecord_Deal", "UpdateRecord_Deal"} {
		fields := props(schemas, name)
		if (fields["bookingBacklog"] != nil) != strings.HasSuffix(name, "_Task") ||
			(fields["rebook"] != nil) != (name == "UpdateRecord_Task") ||
			(fields["assignmentResolution"] != nil) != (name == "UpdateRecord_TaskList") {
			t.Error("unexpected task command fields", name, fields)
		}
	}
	delete(list.Fields, "sharingEnabled")
	delete(task.Fields, "assignee")
	restricted, err := projectOpenAPI(catalog)
	if err != nil {
		t.Fatal(err)
	}
	schemas = objectAt(t, restricted, "components", "schemas")
	if props(schemas, "UpdateRecord_Task")["rebook"] != nil || props(schemas, "UpdateRecord_TaskList")["assignmentResolution"] != nil {
		t.Fatal("task confirmation without editable fields")
	}
}
