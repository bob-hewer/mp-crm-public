package v1

import (
	"encoding/json"
	"os"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"testing"

	"mpcrm/internal/core/document"
	"mpcrm/internal/core/records"
)

func openAPI(t *testing.T) map[string]any {
	t.Helper()
	data, err := os.ReadFile("openapi.json")
	if err != nil {
		t.Fatal(err)
	}
	var document map[string]any
	if err := json.Unmarshal(data, &document); err != nil {
		t.Fatal(err)
	}
	return document
}

func objectAt(t *testing.T, data map[string]any, keys ...string) map[string]any {
	t.Helper()
	for _, key := range keys {
		value, ok := data[key].(map[string]any)
		if !ok {
			t.Fatalf("missing OpenAPI object %v at %s", keys, key)
		}
		data = value
	}
	return data
}

func TestOpenAPIRoutesAndSchemas(t *testing.T) {
	doc := openAPI(t)
	paths := objectAt(t, doc, "paths")
	ops := objectAt(t, paths, "/api/v1")
	if doc["openapi"] != "3.1.0" || len(ops) != 1 {
		t.Fatal("expected the version probe in the OpenAPI 3.1 contract")
	}
	get := objectAt(t, ops, "get")
	wantSecurity := []any{map[string]any{"apiKeyBearer": []any{}}}
	scheme := objectAt(t, doc, "components", "securitySchemes", "apiKeyBearer")
	if !reflect.DeepEqual(get["security"], wantSecurity) || scheme["type"] != "http" || scheme["scheme"] != "bearer" {
		t.Fatal("GET must require the HTTP Bearer security scheme")
	}
	for code, name := range map[string]string{"200": "Version", "401": "Unauthorized", "503": "Unavailable"} {
		if ref := objectAt(t, get, "responses", code)["$ref"]; ref != "#/components/responses/"+name {
			t.Errorf("GET response %s has reference %q", code, ref)
		}
	}
	schemas := objectAt(t, doc, "components", "schemas")
	for name, fields := range map[string][]any{"Version": {"version"}, "ErrorResponse": {"error"}, "Error": {"code", "message"}} {
		schema := objectAt(t, schemas, name)
		if schema["type"] != "object" || schema["additionalProperties"] != false || !reflect.DeepEqual(schema["required"], fields) {
			t.Errorf("unexpected schema for %s: %v", name, schema)
		}
	}
	if v := objectAt(t, schemas, "Version", "properties", "version"); v["const"] != "v1" || v["type"] != "string" {
		t.Errorf("unexpected version property: %v", v)
	}
}

func TestOpenAPIDescribesEveryPublicOperation(t *testing.T) {
	doc := openAPI(t)
	const collection = "/api/v1/records/{object}"
	specs := map[string]map[string][]string{
		"/api/v1/actions":                       {"get": {"200", "WorkflowActions", ""}},
		"/api/v1/actions/{key}/preview":         {"post": {"200", "WorkflowPreview", "WorkflowInput"}},
		"/api/v1/actions/{key}/run":             {"post": {"202", "WorkflowReceipt", "WorkflowInput"}},
		"/api/v1/webhooks/{key}":                {"post": {"202", "WorkflowReceipt", "WorkflowInput"}},
		"/api/v1/workflow-runs/{id}":            {"get": {"200", "WorkflowRun", ""}},
		"/api/v1/workflow-runs/{id}/cancel":     {"post": {"204", "", ""}},
		"/api/v1/workflow-runs/{id}/retry":      {"post": {"204", "", ""}},
		"/api/v1/openapi.json":                  {"get": {"200", "OpenAPI", ""}},
		"/api/v1/expressions/functions":         {"get": {"200", "ExpressionFunctions", ""}},
		collection + "/schema":                  {"get": {"200", "RecordSchema", ""}},
		"/api/v1/records":                       {"get": {"200", "ObjectCatalog", ""}},
		"/api/v1/tags":                          {"get": {"200", "PublicTagCatalog", ""}},
		collection + "/duplicates":              {"post": {"200", "DuplicateMatches", "DuplicateRequest"}},
		collection + "/merge":                   {"post": {"200", "MergeResult", "MergeCommand"}},
		collection + "/upsert":                  {"post": {"200", "Record", "UpsertCommand"}},
		collection + "/capabilities":            {"post": {"200", "RowCapabilities", "CapabilityRequest"}},
		collection + "/selections":              {"post": {"201", "RecordSelection", "SelectionRequest"}},
		collection + "/bulk":                    {"post": {"200", "BatchResult", "BatchCommand"}},
		collection + "/bulk/{id}":               {"get": {"200", "BatchResult", ""}},
		collection + "/trash/empty":             {"post": {"201", "BatchResult", "EmptyTrashCommand"}},
		collection + "/trash":                   {"get": {"200", "TrashPage", ""}},
		collection + "/trash/{id}":              {"get": {"200", "TrashedRow", ""}},
		collection + "/trash/{id}/restore":      {"post": {"200", "Record", "RestoreCommand"}},
		collection + "/trash/{id}/purge":        {"post": {"204", "", "PurgeCommand"}},
		collection + "/{id}/comments":           {"get": {"200", "CommentPage", ""}, "post": {"201", "Comment", "CommentInput"}},
		collection + "/{id}/pipeline":           {"get": {"200", "PipelineState", ""}},
		collection + "/{id}/transition":         {"post": {"200", "Record", "TransitionCommand"}},
		collection + "/{id}/transition-preview": {"post": {"200", "Record", "TransitionCommand"}},
		collection + "/{id}/lifecycle-preview":  {"post": {"200", "LifecyclePreview", "LifecyclePreviewRequest"}},
		collection + "/{id}/archive":            {"post": {"204", "", "LifecycleCommand"}},
		collection + "/views":                   {"get": {"200", "ViewList", ""}, "post": {"201", "SavedView", "ViewSpec"}},
		collection + "/views/{id}":              {"put": {"200", "SavedView", "ReplaceView"}, "delete": {"204", "", ""}},
		collection + "/views/preferences":       {"put": {"200", "ViewPreferences", "ViewPreferences"}},
		collection + "/query":                   {"post": {"200", "QueryPage", "RecordQuery"}},
		"/api/v1/search":                        {"post": {"200", "SearchPage", "PublicRecordSearch"}},
		"/api/v1/attachments":                   {"post": {"201", "Attachment", "binary"}},
		"/api/v1/attachments/{id}":              {"get": {"200", "FileBytes", ""}, "delete": {"204", "", ""}},
		"/api/v1/attachments/{id}/info":         {"get": {"200", "Attachment", ""}},
		"/api/v1/attachments/{id}/crop":         {"post": {"200", "Attachment", "ImageCrop"}},
		"/api/v1/storage/{purpose}":             {"post": {"201", "StoredFile", "binary"}},
		"/api/v1/storage/{purpose}/{id}":        {"get": {"200", "FileBytes", ""}},
		"/api/v1":                               {"get": {"200", "Version", ""}},
		collection:                              {"get": {"200", "RecordPage", ""}, "post": {"201", "Record", "CreateRecord"}},

		collection + "/{id}/comments/{commentId}":                        {"patch": {"204", "", "CommentEdit"}, "delete": {"204", "", ""}},
		collection + "/{id}":                                             {"get": {"200", "Record", ""}, "patch": {"200", "Record", "UpdateRecord"}, "delete": {"204", "", ""}},
		collection + "/{id}/relations/{field}":                           {"get": {"200", "Record", ""}, "put": {"200", "Record", "SetRelation"}, "delete": {"204", "", ""}},
		collection + "/{id}/relations/{field}/{targetObject}/{targetId}": {"put": {"200", "Record", ""}, "delete": {"204", "", ""}},
	}
	paths := objectAt(t, doc, "paths")
	if len(paths) != len(specs) {
		t.Fatalf("public paths %v", reflect.ValueOf(paths).MapKeys())
	}
	for path, methods := range specs {
		group := objectAt(t, paths, path)
		if len(group) != len(methods) {
			t.Errorf("unexpected operations at %s", path)
		}
		for method, want := range methods {
			op := objectAt(t, group, method)
			if !reflect.DeepEqual(op["security"], []any{map[string]any{"apiKeyBearer": []any{}}}) {
				t.Errorf("%s %s lacks bearer security", method, path)
			}
			response := objectAt(t, op, "responses", want[0])
			if want[1] != "" && response["$ref"] != "#/components/responses/"+want[1] {
				t.Errorf("wrong %s %s success schema", method, path)
			}
			_, hasBody := op["requestBody"]
			if (want[2] != "") != hasBody {
				t.Errorf("%s %s request body mismatch", method, path)
			}
			if want[2] == "binary" {
				if objectAt(t, op, "requestBody", "content", "application/octet-stream", "schema")["format"] != "binary" {
					t.Fatal("missing binary upload schema")
				}
			} else if want[2] != "" && objectAt(t, op, "requestBody", "content", "application/json", "schema")["$ref"] != "#/components/schemas/"+want[2] {
				t.Errorf("%s %s missing request schema", method, path)
			}
			for _, code := range []string{"401", "503"} {
				objectAt(t, op, "responses", code)
			}
		}
	}
	for path, methods := range map[string]map[string][]string{
		"/api/v1/actions/{key}/preview":     {"post": {"WorkflowKey"}},
		"/api/v1/actions/{key}/run":         {"post": {"WorkflowKey", "WorkflowRequestKey"}},
		"/api/v1/webhooks/{key}":            {"post": {"WorkflowKey", "WorkflowRequestKey"}},
		"/api/v1/workflow-runs/{id}":        {"get": {"WorkflowRunID"}},
		"/api/v1/workflow-runs/{id}/cancel": {"post": {"WorkflowRunID"}},
		"/api/v1/workflow-runs/{id}/retry":  {"post": {"WorkflowRunID"}},
		collection + "/duplicates":          {"post": {"ObjectKey"}},
		collection + "/merge":               {"post": {"ObjectKey"}},
		collection + "/upsert":              {"post": {"ObjectKey", "IdempotencyKey"}},
		collection + "/{id}/comments":       {"post": {"ObjectKey", "RecordID"}},
	} {
		for method, names := range methods {
			var expected []any
			for _, name := range names {
				expected = append(expected, map[string]any{"$ref": "#/components/parameters/" + name})
			}
			if !reflect.DeepEqual(objectAt(t, paths, path, method)["parameters"], expected) {
				t.Errorf("unexpected parameters for %s %s", method, path)
			}
		}
	}
	if objectAt(t, paths, collection+"/trash/empty", "post", "responses", "200")["$ref"] != "#/components/responses/BatchResult" {
		t.Fatal("missing empty trash response")
	}
	if objectAt(t, paths, collection+"/upsert", "post", "responses", "202")["$ref"] != "#/components/responses/UpsertAccepted" {
		t.Fatal("missing conflict receipt")
	}
	if paths[collection+"/conflicts"] != nil || paths[collection+"/conflicts/{id}/resolve"] != nil {
		t.Fatal("browser-only conflict administration leaked into the public API")
	}
	if objectAt(t, paths, collection+"/bulk", "post", "responses", "201")["$ref"] != "#/components/responses/BatchResult" {
		t.Fatal("missing chunked job response")
	}
	targets := objectAt(t, paths, collection+"/{id}/relations/{field}/{targetObject}/{targetId}")
	for _, method := range []string{"put", "delete"} {
		params := objectAt(t, targets, method)["parameters"]
		want := []any{}
		for _, p := range []string{"ObjectKey", "RecordID", "RelationKey", "TargetObject", "TargetID", "Version", "IdempotencyKey"} {
			want = append(want, map[string]any{"$ref": "#/components/parameters/" + p})
		}
		if method == "delete" {
			want = append(want, map[string]any{"$ref": "#/components/parameters/PreferUnlink"})
		}
		if !reflect.DeepEqual(params, want) {
			t.Errorf("%s target path parameters: %v", method, params)
		}
	}
	if objectAt(t, targets, "delete", "responses", "200")["$ref"] != "#/components/responses/UnlinkRepresentation" {
		t.Fatal("missing optional unlink representation")
	}
	schemas := objectAt(t, doc, "components", "schemas")
	for name, required := range map[string][]any{"DuplicateRequest": {"values"}, "DuplicateMatch": {"id", "version", "fields", "unique"}, "DuplicateMatches": {"items"}, "UpsertCommand": {"values"}, "MergeCommand": {"target", "source", "confirm"}, "MergeResult": {"target", "source", "suggestedValues", "targetWasTrashed", "sourceWasTrashed", "linked", "applied"}, "Record": {"id", "version", "values"}, "RelatedRecord": {"id", "object", "values"}, "SetRelation": {"version", "values"}, "UpdateRecord": {"version", "values"}} {
		if s := objectAt(t, schemas, name); !reflect.DeepEqual(s["required"], required) || s["additionalProperties"] != false {
			t.Errorf("wrong %s schema", name)
		}
	}
	if _, ok := schemas["Draft"]; ok {
		t.Fatal("form schema on public API")
	}

}

func TestOpenAPIRecordComments(t *testing.T) {
	doc := openAPI(t)
	methods := objectAt(t, doc, "paths", "/api/v1/records/{object}/{id}/comments")
	params := objectAt(t, methods, "get")["parameters"].([]any)
	query := apiMap{}
	for _, raw := range params {
		p := raw.(apiMap)
		if p["in"] == "query" {
			query[p["name"].(string)] = p["schema"]
		}
	}
	limit := objectAt(t, query, "limit")
	if len(query) != 2 || objectAt(t, query, "before")["type"] != "string" ||
		limit["minimum"] != float64(1) || limit["maximum"] != float64(records.MaxCollaborationPage) || limit["default"] != float64(50) {
		t.Fatal("unexpected discussion pagination", query)
	}
	schemas := objectAt(t, doc, "components", "schemas")
	page := objectAt(t, schemas, "CommentPage", "properties")
	if objectAt(t, page, "items", "items")["$ref"] != "#/components/schemas/Comment" || objectAt(t, page, "nextCursor")["type"] != "string" {
		t.Fatal("unexpected comment page", page)
	}
	for name, required := range map[string][]any{"CommentInput": {"id", "text"}, "Comment": {"id", "text", "createdAt", "version"}} {
		schema := objectAt(t, schemas, name)
		props := objectAt(t, schema, "properties")
		if schema["additionalProperties"] != false || !reflect.DeepEqual(schema["required"], required) ||
			props["attachments"] != nil || objectAt(t, props, "id")["$ref"] != "#/components/schemas/RecordId" ||
			objectAt(t, props, "replyTo")["$ref"] != "#/components/schemas/RecordId" ||
			objectAt(t, props, "format")["maxItems"] != float64(records.MaxCommentSpans) ||
			objectAt(t, props, "mentions")["maxItems"] != float64(records.MaxMentions) {
			t.Fatal(name, props)
		}
	}
	input := objectAt(t, schemas, "CommentInput", "properties")
	if input["authorId"] != nil || input["createdAt"] != nil || objectAt(t, input, "text")["maxLength"] != float64(records.MaxCommentBytes) {
		t.Fatal("unexpected comment input", input)
	}
	if objectAt(t, schemas, "CommentSpan", "properties", "href")["maxLength"] != float64(records.MaxCommentHrefBytes) {
		t.Error("unexpected comment link limit")
	}
}

func TestOpenAPISmartFilters(t *testing.T) {
	schemas := objectAt(t, openAPI(t), "components", "schemas")
	constraints := []any{map[string]any{"$ref": "#/components/schemas/SmartFilterConstraints"}}
	for _, name := range []string{"ViewSpec", "ReplaceView", "SavedView"} {
		schema := objectAt(t, schemas, name)
		if !reflect.DeepEqual(schema["allOf"], constraints) {
			t.Errorf("%s missing smart filter constraints", name)
		}
		for _, key := range []string{"smartFilter", "replaceFilter"} {
			if flag := objectAt(t, schema, "properties", key); flag["type"] != "boolean" || flag["default"] != false {
				t.Errorf("unexpected %s.%s flag %v", name, key, flag)
			}
		}
	}
}

func TestOpenAPIWorkflowContracts(t *testing.T) {
	doc := openAPI(t)
	key := objectAt(t, doc, "components", "parameters", "WorkflowRequestKey")
	if key["name"] != "Idempotency-Key" || key["required"] != true || key["in"] != "header" {
		t.Fatal(key)
	}
	schemas := objectAt(t, doc, "components", "schemas")
	if params := objectAt(t, schemas, "WorkflowParameter", "properties"); len(params) != 2 || params["kind"] == nil || params["required"] == nil {
		t.Fatal("integration summaries should contain only the binding kind and required flag", params)
	}
	run := objectAt(t, schemas, "WorkflowRun", "properties")
	for _, name := range []string{"result", "root", "task", "approval", "delivery", "taskMove"} {
		if run[name] != nil {
			t.Errorf("browser-only property %s in API key run schema", name)
		}
	}
	input := objectAt(t, schemas, "WorkflowInput")
	ids := objectAt(t, input, "properties", "ids")
	if ids["maxItems"] != float64(200) || ids["uniqueItems"] != true || input["additionalProperties"] != false ||
		!reflect.DeepEqual(objectAt(t, input, "not")["required"], []any{"id", "ids"}) {
		t.Fatal(input)
	}
	if objectAt(t, schemas, "WorkflowPreview", "properties")["id"] != nil ||
		!reflect.DeepEqual(objectAt(t, schemas, "WorkflowReceipt")["required"], []any{"id", "version"}) {
		t.Fatal("only accepted runs have an identity")
	}
	launches := objectAt(t, schemas, "WorkflowReceipt", "properties", "launches")
	launch := objectAt(t, schemas, "WorkflowLaunch")
	if launches["minItems"] != float64(2) || objectAt(t, launches, "items")["$ref"] != "#/components/schemas/WorkflowLaunch" ||
		!reflect.DeepEqual(launch["required"], []any{"id", "version"}) || objectAt(t, launch, "properties", "outgoing")["type"] != "boolean" ||
		objectAt(t, launch, "properties")["inline"] != nil {
		t.Fatal("unexpected action launch schema", launches, launch)
	}
	if objectAt(t, schemas, "Error", "properties", "issue")["$ref"] != "#/components/schemas/WorkflowIssue" ||
		objectAt(t, doc, "paths", "/api/v1/webhooks/{key}", "post")["x-integration-only"] != true {
		t.Fatal("missing workflow error or integration boundary")
	}
}

func TestOpenAPIRecordIndexes(t *testing.T) {
	schemas := objectAt(t, openAPI(t), "components", "schemas")
	props := objectAt(t, schemas, "RecordSchema", "properties")
	if props["duplicateFields"] != nil || props["uniqueSets"] != nil || objectAt(t, props, "indexes")["$ref"] != "#/components/schemas/RecordIndexes" {
		t.Fatal(props)
	}
	indexes := objectAt(t, schemas, "RecordIndexes")
	if indexes["additionalProperties"] != false || !reflect.DeepEqual(indexes["required"], []any{"fields", "groups"}) {
		t.Fatal(indexes)
	}
	singles := objectAt(t, indexes, "properties", "fields")
	groups := objectAt(t, indexes, "properties", "groups")
	if singles["maxItems"] != nil || objectAt(t, singles, "items")["$ref"] != "#/components/schemas/RecordFieldIndex" ||
		groups["maxItems"] != float64(8) || objectAt(t, groups, "items")["$ref"] != "#/components/schemas/RecordCompositeIndex" {
		t.Fatal(indexes)
	}
	index := objectAt(t, schemas, "RecordFieldIndex")
	if index["additionalProperties"] != false || !reflect.DeepEqual(index["required"], []any{"field", "unique", "dedup"}) || objectAt(t, index, "properties", "field")["type"] != "string" {
		t.Fatal(index)
	}
	group := objectAt(t, schemas, "RecordCompositeIndex")
	fields := objectAt(t, group, "properties", "fields")
	if group["additionalProperties"] != false || !reflect.DeepEqual(group["required"], []any{"id", "fields", "unique", "dedup"}) || fields["uniqueItems"] != true || fields["minItems"] != float64(2) || fields["maxItems"] != float64(8) {
		t.Fatal(group)
	}
	const groupID = "#/components/schemas/IndexGroupId"
	match := objectAt(t, schemas, "DuplicateMatch")
	id := objectAt(t, schemas, "IndexGroupId")
	if objectAt(t, group, "properties", "id")["$ref"] != groupID || objectAt(t, match, "properties", "groupId")["$ref"] != groupID ||
		id["type"] != "integer" || id["format"] != "int64" || id["minimum"] != float64(1) || id["maximum"] != float64(9007199254740991) {
		t.Fatal("index and duplicate match group IDs must agree")
	}
	if objectAt(t, match, "if", "properties", "fields")["minItems"] != float64(2) ||
		!reflect.DeepEqual(objectAt(t, match, "then")["required"], []any{"groupId"}) ||
		!reflect.DeepEqual(objectAt(t, match, "else", "not")["required"], []any{"groupId"}) {
		t.Fatal(match)
	}
	if objectAt(t, group, "properties", "unique")["const"] != true || objectAt(t, group, "properties", "dedup")["const"] != false {
		t.Fatal(group)
	}
	for _, flag := range []string{"unique", "dedup"} {
		if objectAt(t, index, "properties", flag)["type"] != "boolean" {
			t.Fatal(flag)
		}
	}
}

func TestOpenAPIQuerySources(t *testing.T) {
	doc := openAPI(t)
	schemas := objectAt(t, doc, "components", "schemas")
	if objectAt(t, schemas, "RecordQuery", "properties", "source")["$ref"] != "#/components/schemas/QuerySource" {
		t.Fatal("missing query source")
	}
	props := objectAt(t, schemas, "QuerySource", "properties")
	if len(props) != 2 || props["object"] == nil || props["id"] == nil || props["draftRevision"] != nil {
		t.Fatal(props)
	}
	objectAt(t, doc, "paths", "/api/v1/records/{object}/query", "post", "responses", "409")
}

func TestOpenAPITypedComparisons(t *testing.T) {
	schemas := objectAt(t, openAPI(t), "components", "schemas")
	expression := objectAt(t, schemas, "QueryExpression")
	if expression["type"] != "string" || expression["minLength"] != float64(1) {
		t.Fatalf("invalid expression contract: %v", expression)
	}
	condition := objectAt(t, schemas, "QueryExpressionComparison")
	if !reflect.DeepEqual(objectAt(t, condition, "properties", "op")["enum"], []any{"eq", "ne", "lt", "lte", "gt", "gte", "contains", "startsWith", "endsWith"}) {
		t.Fatal("expression comparison operators")
	}
	variants, ok := objectAt(t, schemas, "QueryFilter")["oneOf"].([]any)
	if !ok {
		t.Fatal("missing filter variants")
	}
	for _, v := range variants {
		if reflect.DeepEqual(v, map[string]any{"$ref": "#/components/schemas/QueryExpressionComparison"}) {
			return
		}
	}
	t.Fatal("expression comparison is unreachable from query filter")
}

func TestPublicTagContract(t *testing.T) {
	schemas := objectAt(t, openAPI(t), "components", "schemas")
	for name, required := range map[string][]any{
		"PublicTagCatalog": {"items"},
		"PublicTag":        {"label", "color", "active"},
		"PublicTagSearch":  {"tag"},
	} {
		schema := objectAt(t, schemas, name)
		if !reflect.DeepEqual(schema["required"], required) || schema["additionalProperties"] != false {
			t.Fatal(name, schema)
		}
	}
	root := objectAt(t, schemas, "PublicTagCatalog", "properties")
	items := objectAt(t, root, "items")
	option := objectAt(t, schemas, "PublicTag", "properties")
	if len(root) != 1 || items["maxItems"] != float64(records.MaxTags) || objectAt(t, items, "items")["$ref"] != "#/components/schemas/PublicTag" ||
		option["key"] != nil || option["id"] != nil || objectAt(t, option, "label")["$ref"] != "#/components/schemas/PublicTagName" ||
		objectAt(t, schemas, "PublicTagName")["maxLength"] != float64(records.MaxTagLabel) ||
		objectAt(t, option, "description")["maxLength"] != float64(records.MaxTagDescription) {
		t.Fatal(items, option)
	}
	search := objectAt(t, schemas, "PublicTagSearch", "properties")
	if !reflect.DeepEqual(objectAt(t, schemas, "PublicRecordSearch")["oneOf"], []any{schemaRef("RecordSearch"), schemaRef("PublicTagSearch")}) ||
		objectAt(t, search, "tag")["$ref"] != "#/components/schemas/PublicTagName" || search["cursor"] == nil || search["search"] != nil ||
		objectAt(t, schemas, "SearchPage", "properties")["nextCursor"] == nil {
		t.Fatal("expected separate text and paginated tag searches")
	}
}

func TestExpressionFunctionContract(t *testing.T) {
	schemas := objectAt(t, openAPI(t), "components", "schemas")
	for name, required := range map[string][]any{
		"ExpressionFunctions": {"functions"},
		"ExpressionFunction":  {"name", "arguments", "result", "example", "empty", "executors"},
		"ExpressionArgument":  {"name", "kinds", "required", "variadic", "hintKey"},
	} {
		schema := objectAt(t, schemas, name)
		if !reflect.DeepEqual(schema["required"], required) || schema["additionalProperties"] != false {
			t.Fatal(name, schema)
		}
	}
	props := objectAt(t, schemas, "ExpressionArgument", "properties")
	for _, bound := range []string{"minimum", "maximum"} {
		if objectAt(t, props, bound)["type"] != "number" {
			t.Fatal(bound)
		}
	}
}

func TestOpenAPIParentFilters(t *testing.T) {
	schemas := objectAt(t, openAPI(t), "components", "schemas")
	if objectAt(t, schemas, "RecordAttributeDescription", "properties", "filterTargets", "items")["type"] != "string" {
		t.Fatal("missing filter targets")
	}
	for _, raw := range objectAt(t, schemas, "QueryFilter")["oneOf"].([]any) {
		v := raw.(map[string]any)
		if v["if"] == nil || objectAt(t, v, "if", "properties", "op")["const"] != "has" {
			continue
		}
		pattern := regexp.MustCompile(objectAt(t, v, "then", "properties", "field")["pattern"].(string))
		for field, ok := range map[string]bool{"owner": true, "owner:Person": true, "owner:person": false, "owner:": false, "owner:Person.name": false, "owner:Person:Team": false} {
			if pattern.MatchString(field) != ok {
				t.Errorf("has pattern for %s", field)
			}
		}
		return
	}
	t.Fatal("missing has constraint")
}

func TestOpenAPICardAndCandidateContracts(t *testing.T) {
	schemas := objectAt(t, openAPI(t), "components", "schemas")
	q := objectAt(t, schemas, "RecordQuery")
	if !reflect.DeepEqual(objectAt(t, q, "dependentRequired")["candidateField"], []any{"source"}) {
		t.Error("candidate field requires a saved source")
	}
	for _, name := range []string{"Record"} {
		if objectAt(t, schemas, name, "properties", "ruleStates", "additionalProperties")["$ref"] != "#/components/schemas/RuleState" {
			t.Errorf("%s has no rule states", name)
		}
	}
	if objectAt(t, schemas, "RuleState", "properties", "requiresOutcome")["type"] != "boolean" {
		t.Error("missing task completion hint")
	}
	access := objectAt(t, schemas, "RelationAccess", "additionalProperties")
	if !reflect.DeepEqual(access["required"], []any{"canOpen"}) || objectAt(t, access, "properties", "canOpen")["type"] != "boolean" {
		t.Error("every single-link access hint requires canOpen")
	}
	for _, name := range []string{"CreateRecord", "UpdateRecord", "SetRelation", "RelatedRecord"} {
		if objectAt(t, schemas, name, "properties")["relationAccess"] != nil {
			t.Errorf("relationAccess on command %s", name)
		}
	}
	field := objectAt(t, schemas, "RecordFieldDescription", "properties")
	if objectAt(t, field, "program")["$ref"] != "#/components/schemas/FieldProgram" {
		t.Error("no checked program on fields")
	}
	for _, name := range []string{"visible", "required", "editable"} {
		if objectAt(t, field, "rules", "properties", name, "items")["$ref"] != "#/components/schemas/QueryFilter" {
			t.Errorf("%s conditions", name)
		}
	}
	if objectAt(t, field, "optionRules", "items", "properties", "conditions", "items")["$ref"] != "#/components/schemas/QueryFilter" {
		t.Error("availability conditions")
	}
}

func TestOpenAPIRelatedFields(t *testing.T) {
	doc := openAPI(t)
	schemas := objectAt(t, doc, "components", "schemas")
	p := objectAt(t, doc, "components", "parameters", "RelatedFields")
	if p["in"] != "query" || p["name"] != "relatedFields" || p["style"] != "form" || p["explode"] != false {
		t.Fatal("expected comma-separated relatedFields", p)
	}
	for _, ref := range []apiMap{objectAt(t, p, "schema"), objectAt(t, schemas, "RecordQuery", "properties", "relatedFields")} {
		if ref["$ref"] != "#/components/schemas/RelatedFields" {
			t.Fatal("query and URL must share the path list", ref)
		}
	}
	list := objectAt(t, schemas, "RelatedFields")
	if list["maxItems"] != float64(1000) || list["uniqueItems"] != true || objectAt(t, list, "items")["$ref"] != "#/components/schemas/RelatedFieldPath" {
		t.Fatal("invalid projection budget", list)
	}
	path := regexp.MustCompile(objectAt(t, schemas, "RelatedFieldPath")["pattern"].(string))
	for key, valid := range map[string]bool{
		"buyer.phone": true, "buyer.office.city": true, "owner:Client.phone": true,
		"name": false, "owner:client.phone": false, "buyer..phone": false,
		"buyer.office.branch.name": false, "buyer.phone:Client": false,
	} {
		if path.MatchString(key) != valid {
			t.Errorf("unexpected path validation for %q", key)
		}
	}
	if objectAt(t, schemas, "Record", "properties", "relatedValues")["$ref"] != "#/components/schemas/RelatedValues" || objectAt(t, schemas, "RelatedValues")["readOnly"] != true {
		t.Error("record lacks display-only output")
	}
	desc := objectAt(t, schemas, "RecordSchema", "properties", "relatedFields", "additionalProperties")
	if desc["$ref"] != "#/components/schemas/RecordFieldDescription" || objectAt(t, desc, "properties", "create")["const"] != false || objectAt(t, desc, "properties", "update")["const"] != false {
		t.Error("related field description must be read-only", desc)
	}
	for _, key := range []string{"program", "rules", "optionRules"} {
		if objectAt(t, desc, "properties")[key] != false {
			t.Errorf("related field description permits %s", key)
		}
	}
}

func TestOpenAPIRecordImages(t *testing.T) {
	doc := openAPI(t)
	schemas := objectAt(t, doc, "components", "schemas")
	formats := objectAt(t, schemas, "ImageInfo", "properties", "format")["enum"].([]any)
	if !slices.Contains(formats, "gif") {
		t.Errorf("missing GIF support for record images: %v", formats)
	}
	for _, name := range []string{"RecordQuery", "RecordSearch"} {
		for key, expected := range map[string]bool{"includeAvatar": true, "includeCover": false} {
			flag := objectAt(t, schemas, name, "properties", key)
			if flag["type"] != "boolean" || flag["default"] != expected {
				t.Errorf("%s.%s: %v", name, key, flag)
			}
		}
	}
	for _, schema := range []apiMap{objectAt(t, schemas, "Record"), objectAt(t, schemas, "RelationAccess", "additionalProperties")} {
		for _, role := range []string{"avatar", "cover"} {
			if objectAt(t, schema, "properties", role)["$ref"] != "#/components/schemas/ImageVariant" {
				t.Errorf("%s must use the shared image descriptor", role)
			}
		}
	}
	trash := objectAt(t, schemas, "TrashedRow", "properties")
	if trash["avatar"] != nil || trash["cover"] != nil || trash["relationAccess"] == nil {
		t.Fatal("only open links have downloadable previews in trash")
	}
	for path, want := range map[string][]string{
		"records/{object}":                        {"includeAvatar", "includeCover"},
		"records/{object}/{id}":                   {"includeAvatar", "includeCover", "relatedFields"},
		"records/{object}/{id}/relations/{field}": {"includeAvatar", "includeCover"},
		"records/{object}/trash":                  {"includeAvatar", "includeCover"},
		"attachments/{id}":                        {"sourceObject", "sourceId", "sourceField"},
	} {
		var got []string
		for _, raw := range objectAt(t, doc, "paths", "/api/v1/"+path, "get")["parameters"].([]any) {
			p := raw.(apiMap)
			if ref, ok := p["$ref"].(string); ok {
				p = objectAt(t, doc, strings.Split(strings.TrimPrefix(ref, "#/"), "/")...)
			}
			if p["in"] == "query" && p["name"] != "limit" && p["name"] != "offset" {
				got = append(got, p["name"].(string))
			}
		}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("%s query options %v, want %v", path, got, want)
		}
	}
}

func TestOpenAPIRecordValidation(t *testing.T) {
	schemas := objectAt(t, openAPI(t), "components", "schemas")
	codes := objectAt(t, schemas, "Error", "properties", "code")["enum"].([]any)
	if !slices.Contains(codes, "VALIDATION_FAILED") || !slices.Contains(codes, "INVALID_RECORD") {
		t.Errorf("validation codes: %v", codes)
	}
	issue := objectAt(t, schemas, "FieldIssue")
	if !slices.Contains(issue["required"].([]any), "severity") {
		t.Error("severity must be explicit")
	}
	levels := objectAt(t, issue, "properties", "severity")["enum"].([]any)
	if len(levels) != 2 || !slices.Contains(levels, "error") || !slices.Contains(levels, "warning") {
		t.Fatal(levels)
	}
}

func TestOpenAPIRootRecordLimits(t *testing.T) {
	spec := openAPI(t)
	schemas := objectAt(t, spec, "components", "schemas")
	for _, name := range []string{"RecordQuery", "RecordSearch", "RecordPage", "TrashPage"} {
		size := objectAt(t, schemas, name, "properties", "limit")
		if size["maximum"] != float64(200) || size["minimum"] != float64(1) {
			t.Errorf("%s: %v", name, size)
		}
		if (name == "RecordQuery" || name == "RecordSearch") && size["default"] != float64(50) {
			t.Errorf("wrong default for %s", name)
		}
	}
	if size := objectAt(t, spec, "components", "parameters", "Limit", "schema"); size["maximum"] != float64(200) || size["default"] != float64(50) {
		t.Error(size)
	}
	for name, field := range map[string]string{"CapabilityRequest": "ids", "SelectionRequest": "exclude", "BatchCommand": "items"} {
		if objectAt(t, schemas, name, "properties", field)["maxItems"] != float64(200) {
			t.Errorf("wrong bound for %s.%s", name, field)
		}
	}
}

func TestOpenAPIDocumentNodes(t *testing.T) {
	node := objectAt(t, openAPI(t), "components", "schemas", "DocumentNode", "properties", "type")
	names, _ := node["enum"].([]any)
	declared := document.Describe().Nodes
	if len(names) != len(declared) {
		t.Fatalf("OpenAPI has %d node types, record API has %d", len(names), len(declared))
	}
	for _, name := range declared {
		if !slices.Contains(names, any(name)) {
			t.Errorf("missing document node %s", name)
		}
	}
}
