package main

import (
	"encoding/json"
	"mpcrm/internal/api/web"
	"os"
	"slices"
	"strings"
	"testing"
)

func TestWebContract(t *testing.T) {
	raw, err := os.ReadFile("../../internal/api/v1/openapi.json")
	if err != nil {
		t.Fatal(err)
	}
	doc, err := generate("https://crm.example", raw)
	if err != nil {
		t.Fatal(err)
	}
	paths := doc["paths"].(obj)
	for _, p := range []string{"/attachments", "/attachments/{id}", "/attachments/{id}/crop", "/attachments/{id}/info", "/profile/avatar", "/profile/avatar/{id}", "/documents/convert", "/expressions/functions", "/iam/auth", "/admin/metadata", "/admin/acl/{object}", "/admin/acl/roles/{key}", "/jobs/imports", "/admin/storage/assignments/{purpose}", "/records/{object}/drafts/{id}/save"} {
		if paths["/api/web"+p] == nil {
			t.Fatalf("missing %s", p)
		}
	}
	op := func(p, method string) obj { return paths["/api/web"+p].(obj)[method].(obj) }
	unlink := op("/records/{object}/{id}/relations/{field}/{targetObject}/{targetId}", "delete")
	unlinkResponses := unlink["responses"].(obj)
	if unlinkResponses["204"] == nil || unlinkResponses["200"] == nil ||
		unlinkResponses["200"].(obj)["$ref"] != "#/components/responses/UnlinkRepresentation" {
		t.Fatal("missing browser unlink response")
	}
	dump := func(v any) string {
		b, e := json.Marshal(v)
		if e != nil {
			t.Fatal(e)
		}
		return string(b)
	}
	if dump(op("/iam/register", "post")["security"]) != "[]" || !strings.Contains(dump(op("/iam/login", "post")["security"]), "challenge") {
		t.Fatal("incorrect login boundary")
	}
	if dump(op("/iam/password/reset", "post")["security"]) != "[]" {
		t.Fatal("reset key redemption requires a session")
	}
	for _, path := range []string{"/iam/session/rotate", "/iam/password/change", "/iam/sessions/revoke", "/admin/iam/accounts/{id}/block", "/admin/iam/accounts/{id}/password-reset"} {
		auth := dump(op(path, "post")["security"])
		if !strings.Contains(auth, "session") || !strings.Contains(auth, "csrf") {
			t.Fatalf("missing browser credential checks %s", path)
		}
	}
	if !strings.Contains(dump(op("/records/{object}/drafts/{id}/save", "post")), "SaveDraft") || !strings.Contains(dump(op("/admin/acl/{object}", "put")["requestBody"]), "ObjectPolicy") {
		t.Fatal("missing mutation schemas")
	}
	for _, path := range []string{"/records/{object}/query", "/records/{object}/duplicates", "/records/{object}/merge", "/search", "/records/{object}/bulk", "/records/{object}/selections", "/records/{object}/capabilities", "/records/{object}/trash/{id}/purge", "/records/{object}/trash/empty", "/records/{object}/views"} {
		if paths["/api/web"+path] == nil {
			t.Fatalf("missing %s", path)
		}
		operation := op(path, "post")
		if dump(operation["security"]) != `[{"csrf":[],"session":[]}]` {
			t.Fatal(operation["security"])
		}
	}
	schemas := doc["components"].(map[string]map[string]obj)["schemas"]
	t.Run("share a personal view", func(t *testing.T) {
		const path = "/records/{object}/views/{id}/share"
		if paths["/api/web"+path] == nil || paths["/api/v1"+path] != nil {
			t.Fatal("expected browser-only view sharing")
		}
		share := op(path, "post")
		if dump(share["security"]) != `[{"csrf":[],"session":[]}]` || !strings.Contains(dump(share["requestBody"]), "ShareView") {
			t.Fatal("missing session, CSRF or versioned request")
		}
		responses := share["responses"].(obj)
		if responses["204"] == nil || responses["204"].(obj)["content"] != nil || responses["409"] == nil {
			t.Fatal("wrong success or conflict response")
		}
		schema := schemas["ShareView"]
		if schema["additionalProperties"] != false || dump(schema["required"]) != `["version","recipientId"]` {
			t.Fatal("sharing accepts only a version and recipient")
		}
	})
	t.Run("live pages and notifications", func(t *testing.T) {
		socket := dump(op("/live", "get")["x-websocket"])
		for _, name := range []string{"LiveSubscribe", "LiveFocus", "LiveReselect", "LiveFrame"} {
			if !strings.Contains(socket, dump(ref(name))) {
				t.Errorf("missing WebSocket message %s", name)
			}
		}
		for name, keys := range map[string][]string{
			"LiveSubscribe": {"csrfToken", "after", "query"},
			"LiveQuery":     {"fields", "relatedFields", "cursor", "offset", "includeTotal"},
			"LiveReselect":  {"query"},
			"LiveFrame":     {"cursor", "changes", "selection", "page"},
			"LivePage":      {"items", "order", "extend", "nextCursor", "total"},
		} {
			props, _ := schemas[name]["properties"].(obj)
			for _, key := range keys {
				if props[key] == nil {
					t.Errorf("missing %s.%s", name, key)
				}
			}
		}
		if dump(schemas["LiveQuery"]["required"]) != `["fields"]` {
			t.Error("live queries must specify fields")
		}
		required, _ := schemas["LivePage"]["required"].([]string)
		if len(required) != 2 || !slices.Contains(required, "items") || !slices.Contains(required, "nextCursor") {
			t.Error("every live page must carry rows and a continuation")
		}
		if !strings.Contains(dump(schemas["LiveFrame"]["then"]), `"required":["order"]`) {
			t.Error("the initial live page must establish order, even for an empty table")
		}
		if schemas["RecordQuery"]["properties"].(obj)["offset"] != nil {
			t.Error("live offset leaked into HTTP queries")
		}
	})
	for _, path := range []string{"availability", "calendar", "backlog", "assignments", "reservations/create", "reservations/change", "reservations/release"} {
		if paths["/api/web/planning/"+path] == nil {
			t.Errorf("missing planning endpoint %s", path)
			continue
		}
		command := op("/planning/"+path, "post")
		if dump(command["security"]) != `[{"csrf":[],"session":[]}]` || strings.Contains(dump(command), "Idempotency-Key") != strings.HasPrefix(path, "reservations/") {
			t.Errorf("wrong planning command policy for %s", path)
		}
	}
	for _, path := range []string{"/tasks/query", "/tasks/preview", "/tasks/apply", "/tasks/context", "/tasks/seen"} {
		if paths["/api/web"+path] == nil {
			t.Errorf("missing task endpoint %s", path)
			continue
		}
		command := op(path, "post")
		if !strings.Contains(dump(command["security"]), "csrf") || strings.Contains(dump(command), "Idempotency-Key") != (path == "/tasks/apply") {
			t.Errorf("invalid task command %s", path)
		}
	}
	for _, endpoint := range presentationEndpoints() {
		action := op(endpoint.path, "post")
		if dump(action["security"]) != `[{"csrf":[],"session":[]}]` || schemas[endpoint.body] == nil ||
			!strings.Contains(dump(action["responses"]), "application/json") ||
			strings.HasSuffix(endpoint.path, "/move") != strings.Contains(dump(action), "Idempotency-Key") {
			t.Errorf("missing presentation contract for %s", endpoint.path)
		}
	}
	for _, name := range []string{"BoardQuery", "CalendarQuery", "DatasetQuery"} {
		schema := dump(schemas[name])
		if strings.Count(schema, "#/components/schemas/RecordQuery") != strings.Count(schema, `"relatedFields":false`) {
			t.Errorf("%s must exclude relatedFields on each embedded query", name)
		}
	}
	for name, field := range map[string]string{"ImportInput": "rows", "ExportInput": "ids", "JobResultPage": "rows"} {
		props := schemas[name]["properties"].(obj)
		if props[field].(obj)["maxItems"] != 200 {
			t.Errorf("%s.%s does not enforce the root limit", name, field)
		}
		if batch, ok := props["batchSize"].(obj); ok && (batch["maximum"] != 200 || batch["default"] != 50) {
			t.Errorf("%s batchSize %v", name, batch)
		}
	}
	for _, endpoint := range profileEndpoints() {
		operation := op(endpoint.path, strings.ToLower(endpoint.method))
		if endpoint.method != "GET" && (dump(operation["security"]) != `[{"csrf":[],"session":[]}]` || !strings.Contains(dump(operation["responses"]), "409")) {
			t.Fatal(operation)
		}
	}
	for _, name := range []string{"Profile", "ProfileChange", "IssuedInvitation", "InvitationRequest", "InvitationPreviewRequest", "InvitationTarget", "RegistrationConflict", "InvalidRegistration"} {
		if schemas[name] == nil {
			t.Errorf("missing profile contract %s", name)
		}
	}
	reg := schemas["Registration"]
	if dump(reg["required"]) != `["login","password"]` ||
		dump(reg["dependentRequired"]) != `{"email":["name"],"name":["email"]}` ||
		dump(reg["if"]) != `{"required":["email"]}` ||
		dump(reg["then"]) != `{"properties":{"login":{"not":{"pattern":"@"}}}}` ||
		reg["properties"].(obj)["email"] == nil || reg["properties"].(obj)["name"] == nil {
		t.Fatal("registration must accept legacy login/password or both profile fields together with a separate username")
	}
	if schemas["Profile"]["properties"].(obj)["email"] == nil || schemas["ProfileChange"]["properties"].(obj)["email"] != nil {
		t.Fatal("profile email must be read only")
	}
	replies := op("/iam/register", "post")["responses"].(obj)
	if !strings.Contains(dump(replies["400"]), "InvalidRegistration") ||
		!strings.Contains(dump(replies["409"]), "RegistrationConflict") {
		t.Fatal("missing registration field errors")
	}
	preview := op("/iam/invitations/preview", "post")
	if dump(preview["security"]) != "[]" || !strings.Contains(dump(preview["requestBody"]), "InvitationPreviewRequest") ||
		!strings.Contains(dump(preview["responses"].(obj)["200"]), "InvitationTarget") ||
		!strings.Contains(dump(preview["responses"].(obj)["403"]), "invalid_invitation") ||
		!strings.Contains(dump(schemas["InvitationTarget"]), `"oneOf"`) {
		t.Fatal(preview)
	}
	conversion := op("/documents/convert", "post")
	if dump(conversion["security"]) != `[{"csrf":[],"session":[]}]` || !strings.Contains(dump(conversion["responses"]), "DocumentConversion") {
		t.Fatal(conversion)
	}
	for _, name := range []string{"DocumentConversion", "DocumentConversionInput", "Document", "DocumentNode", "DocumentMark", "DocumentSchema"} {
		if schemas[name] == nil {
			t.Errorf("missing document contract %s", name)
		}
	}
	var public struct {
		Components struct{ Schemas map[string]obj }
	}
	if err := json.Unmarshal(raw, &public); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"/actions", "/actions/{key}/preview", "/actions/{key}/run", "/workflow-runs/{id}", "/workflow-runs/{id}/cancel", "/workflow-runs/{id}/retry", "/workflow-runs/{id}/answer", "/workflow-inbox", "/admin/workflows/{key}", "/admin/workflows/{key}/publish"} {
		group, ok := paths["/api/web"+path].(obj)
		if !ok {
			t.Fatalf("missing workflow path %s", path)
		}
		for method, entry := range group {
			security := dump(entry.(obj)["security"])
			if !strings.Contains(security, "session") || strings.Contains(security, "csrf") != (method != "get") {
				t.Fatalf("workflow security %s %s: %s", method, path, security)
			}
		}
	}
	if paths["/api/web/webhooks/{key}"] != nil || !strings.Contains(dump(schemas["WebError"]), "WorkflowIssue") {
		t.Fatal("incorrect workflow transport")
	}
	for _, name := range []string{"WorkflowIssue", "WorkflowInput", "WorkflowRun", "WorkflowActions", "WorkflowReceipt", "WorkflowPreview"} {
		if schemas[name] == nil || dump(schemas[name]) != dump(public.Components.Schemas[name]) {
			t.Errorf("inconsistent workflow schema %s", name)
		}
	}
	for _, name := range []string{"WorkflowDefinition", "WorkflowNode", "WorkflowCommand", "WorkflowBinding", "WorkflowDraft", "WorkflowInbox", "WorkflowAnswer", "SaveWorkflow", "PublishWorkflow"} {
		if schemas[name] == nil || public.Components.Schemas[name] != nil {
			t.Errorf("%s must be browser-only", name)
		}
	}
	if paths["/api/web/records/{object}/upsert"] != nil || schemas["UpsertCommand"] != nil || schemas["UpsertAccepted"] != nil {
		t.Fatal("integration-only upsert is exposed to the browser")
	}
	treePath := "/records/{object}/{id}/attachment-tree"
	if paths["/api/web"+treePath] == nil || strings.Contains(string(raw), "attachment-tree") {
		t.Fatal("attachment tree must be limited to the browser API")
	}
	tree := op(treePath, "post")
	if dump(tree["security"]) != `[{"csrf":[],"session":[]}]` || strings.Contains(dump(tree["parameters"]), "Idempotency-Key") ||
		!strings.Contains(dump(tree["requestBody"]), "AttachmentTreeQuery") || !strings.Contains(dump(tree["responses"]), "AttachmentTreePage") {
		t.Fatal("incomplete attachment tree operation", tree)
	}
	input := schemas["AttachmentTreeQuery"]["properties"].(obj)
	if input["path"].(obj)["maxItems"] != 4 || input["limit"].(obj)["maximum"] != 200 || input["limit"].(obj)["default"] != 50 ||
		input["offset"].(obj)["minimum"] != 0 || schemas["AttachmentTreeHop"]["additionalProperties"] != false {
		t.Fatal("incorrect attachment tree input", input)
	}
	if !strings.Contains(dump(input["field"]), "$comment") || strings.Contains(dump(schemas["AttachmentTreeHop"]), "$comment") ||
		input["includeTotal"].(obj)["type"] != "boolean" || schemas["AttachmentTreePage"]["properties"].(obj)["total"].(obj)["minimum"] != 0 {
		t.Fatal("incorrect discussion or total contract", input)
	}
	items := dump(schemas["AttachmentTreeItem"])
	for _, kind := range []string{"image", "attachments", "comments", "$comment", "relation", "record", "file"} {
		if !strings.Contains(items, `"`+kind+`"`) {
			t.Error("missing attachment tree item kind", kind)
		}
	}
	list := op("/records/{object}/conflicts", "get")
	resolve := op("/records/{object}/conflicts/{id}/resolve", "post")
	if dump(list["security"]) != `[{"session":[]}]` || !strings.Contains(dump(list["parameters"]), "state") || !strings.Contains(dump(list["responses"]), "ConflictPage") || schemas["UpsertConflict"] == nil {
		t.Fatal("missing administrator conflict list")
	}
	if dump(resolve["security"]) != `[{"csrf":[],"session":[]}]` || !strings.Contains(dump(resolve["requestBody"]), "ResolveConflict") || !strings.Contains(dump(resolve["responses"]), "schemas/Record") {
		t.Fatal("missing administrator conflict resolution")
	}
	if !strings.Contains(dump(schemas["ProfileAvatar"]), `"enum":["png","jpeg","webp"]`) ||
		!strings.Contains(dump(op("/profile/avatar", "put")["requestBody"]), "ProfileAvatar") ||
		!strings.Contains(dump(op("/profile/avatar/{id}", "get")["responses"]), "ProfileAvatar") {
		t.Error("profile avatar formats must stay independent of business record images")
	}
	download := op("/attachments/{id}", "get")
	if !strings.Contains(dump(download["description"]), "sourceObject") {
		t.Error("missing relation download instructions")
	}
	for _, name := range []string{"sourceObject", "sourceId", "sourceField"} {
		if !strings.Contains(dump(download["parameters"]), name) {
			t.Errorf("missing %s on attachment download", name)
		}
	}
	for _, name := range []string{"ImageVariant", "RecordSearch", "Record", "RelatedFields", "RelatedFieldPath", "RelatedValues", "RecordQuery", "TrashedRow", "RelationAccess", "FieldIssue", "VersionedID", "DuplicateRequest", "DuplicateMatch", "DuplicateMatches", "MergeCommand", "MergeResult", "QueryFilter", "RecordAttributeDescription", "LifecyclePreview", "ObjectCatalog", "RowCapabilities", "BatchCommand", "BatchResult", "RecordSelection", "TrashPage", "EmptyTrashCommand", "RecordIndexes", "RecordFieldIndex", "IndexGroupId", "RecordCompositeIndex", "ViewList", "SavedView", "ViewPreferences"} {
		if schemas[name] == nil || dump(schemas[name]) != dump(public.Components.Schemas[name]) {
			t.Fatalf("browser and public schemas diverge for %s", name)
		}
	}
	for _, name := range []string{"RoleDefinition", "ObjectPolicy"} {
		if !strings.Contains(dump(schemas[name]), "protected_fields") {
			t.Fatalf("missing protected field grant in %s", name)
		}
	}
	related := map[string]bool{
		"get /api/web/records/{object}/{id}":          true,
		"get /api/web/records/{object}/schema":        true,
		"post /api/web/records/{object}/drafts":       true,
		"get /api/web/records/{object}/drafts/{id}":   true,
		"patch /api/web/records/{object}/drafts/{id}": true,
	}
	for path, methods := range paths {
		for method, raw := range methods.(obj) {
			id := method + " " + path
			if strings.Contains(dump(raw.(obj)["parameters"]), "#/components/parameters/RelatedFields") != related[id] {
				t.Errorf("wrong relatedFields support on %s", id)
			}
			delete(related, id)
		}
	}
	if len(related) > 0 || dump(schemas["Draft"]["properties"].(obj)["relatedValues"]) != dump(ref("RelatedValues")) {
		t.Fatal("missing related-field projections", related)
	}
	editor := schemas["RecordSchema"]
	if !strings.Contains(dump(editor), "maxItems") || !strings.Contains(dump(schemas["Draft"]), "relatedRuleStates") || !strings.Contains(dump(op(layoutPath, "get")), "304") || !strings.Contains(dump(op("/records/{object}/schema", "get")), "fields") || !strings.Contains(dump(op(relationEditPath+"/validate", "post")), "MembershipDelta") {
		t.Fatal("missing editor contract")
	}
	delete(editor["properties"].(obj), "validation")
	if dump(editor) != dump(public.Components.Schemas["RecordSchema"]) {
		t.Fatal("unrelated shared record schema changes")
	}
	if schemas["DraftPreview"] == nil || public.Components.Schemas["DraftPreview"] != nil {
		t.Fatal("draft preview must be browser-only")
	}
	if !strings.Contains(dump(schemas["RecordQuery"]), "QuerySource") || !strings.Contains(dump(schemas["QuerySource"]), "draftRevision") || !strings.Contains(dump(schemas["QueryFilter"]), "notOneOf") {
		t.Fatal("missing source or collection schema")
	}
	if !strings.Contains(dump(schemas["QueryFilter"]), "QueryExpressionComparison") || !strings.Contains(dump(schemas["QueryExpressionComparison"]), "QueryExpression") || schemas["QueryExpression"] == nil {
		t.Fatal("browser queries lack numeric comparisons")
	}
	for _, path := range []string{"/theme", "/admin/theme", "/theme/preferences"} {
		method := "put"
		if path == "/theme" {
			method = "get"
		}
		route := op(path, method)
		if !strings.Contains(dump(route["responses"]), "ThemeState") || schemas["ThemeState"] == nil || !strings.Contains(dump(route["security"]), "session") {
			t.Fatal("theme contract", route)
		}
		if method == "put" && (!strings.Contains(dump(route["security"]), "csrf") || !strings.Contains(dump(route["responses"]), "409") || route["requestBody"] == nil) {
			t.Fatal("theme replacement", route)
		}
	}
	functions := op("/expressions/functions", "get")
	if dump(functions["security"]) != `[{"session":[]}]` || !strings.Contains(dump(functions["responses"]), "ExpressionFunctions") || schemas["ExpressionFunction"] == nil || schemas["ExpressionArgument"] == nil {
		t.Fatal("missing session-protected function catalog")
	}
	spec := dump(doc)
	if strings.Contains(spec, "apiKeyBearer") || strings.Contains(spec, "/api/v1") || !strings.Contains(spec, "X-CSRF-Token") || !strings.Contains(spec, "__Host-mpcrm-session-") {
		t.Fatal("invalid web transport")
	}
	if _, err := generate("https://crm.example", []byte("{}")); err == nil {
		t.Fatal("a missing shared contract was accepted")
	}
}

func TestRouterDisagreementFailsGeneration(t *testing.T) {
	router := web.NewRouter("http://localhost:3300", web.Providers{})
	for _, tc := range []struct {
		path       string
		operations obj
	}{
		{"/missing", obj{"get": obj{}}},
		{"/iam/register", obj{"get": obj{}}},
		{"/iam/login", obj{"get": obj{}, "post": obj{}}},
	} {
		if verifyMethods(router, tc.path, tc.operations) == nil {
			t.Errorf("accepted incorrect documentation of %s", tc.path)
		}
	}
}

func TestStorageAndJobDocumentsExposePublicWireTypes(t *testing.T) {
	raw, err := os.ReadFile("../../internal/api/v1/openapi.json")
	if err != nil {
		t.Fatal(err)
	}
	doc, err := generate("https://crm.example", raw)
	if err != nil {
		t.Fatal(err)
	}
	paths := doc["paths"].(obj)
	op := func(p, m string) obj { return paths["/api/web"+p].(obj)[m].(obj) }
	dump := func(x any) string {
		b, err := json.Marshal(x)
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}
	runs := op("/jobs", "get")
	if got := dump(runs["parameters"]); !strings.Contains(got, "scheduleId") || !strings.Contains(got, "offset") || !strings.Contains(got, "limit") {
		t.Fatal(got)
	}
	for _, test := range []struct{ path, method, field, want string }{
		{"/jobs", "get", "responses", "OwnedJobRun"}, {"/jobs/{id}", "get", "responses", "OwnedJobRun"},
		{"/admin/jobs/runs", "get", "responses", "JobRun"}, {"/admin/metadata", "post", "responses", "MetadataChangeError"}, {"/jobs/{id}/result", "get", "responses", "JobResultPage"},
		{"/jobs/imports/preview", "post", "requestBody", "multipart/form-data"}, {"/jobs/imports/preview", "post", "responses", "SheetPreview"},
		{"/jobs/imports/apply", "post", "parameters", "Idempotency-Key"}, {"/jobs/imports/apply", "post", "responses", "Location"},
		{"/jobs/exports/file", "post", "requestBody", "SheetExport"}, {"/jobs/{id}/file", "get", "responses", "text/csv"}, {"/jobs/{id}/file", "get", "responses", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"},
		{"/jobs/imports", "post", "requestBody", "application/x-ndjson"}, {"/jobs/imports", "post", "requestBody", "ImportInput"}, {"/jobs/exports", "post", "responses", "Location"},
		{"/admin/storage/connections", "post", "requestBody", "StorageConnectionInput"}, {"/admin/storage/connections", "get", "responses", "StorageConnection"},
		{"/admin/storage/folders/list", "post", "responses", "StorageFolderPage"}, {"/admin/storage/folders/create", "post", "requestBody", "StorageFolderCreate"},
		{"/admin/storage/assignments/{purpose}", "put", "requestBody", "StorageSelection"}, {"/admin/jobs/schedules", "post", "requestBody", "JobScheduleInput"},
	} {
		if got := dump(op(test.path, test.method)[test.field]); !strings.Contains(got, test.want) {
			t.Errorf("%s %s: %s", test.method, test.path, got)
		}
	}
	schemas := doc["components"].(map[string]map[string]obj)["schemas"]
	if got := dump(schemas["OwnedJobRun"]); !strings.Contains(got, "ImportRowFailure") || strings.Contains(dump(schemas["JobRun"]), "rowFailure") {
		t.Fatalf("wrong owner-only diagnostic schema: %s", got)
	}
	if got := dump(schemas["Draft"]); strings.Contains(got, "DraftVersionConflict") || !strings.Contains(got, "NewRelatedRecord") {
		t.Fatalf("draft must allow only new nodes: %s", got)
	}
	if got := dump(schemas["MetadataChangeError"]); !strings.Contains(got, "MetadataIssue") {
		t.Fatalf("metadata change error lacks its issue schema: %s", got)
	}
	for _, name := range []string{"JobRun", "JobSchedule", "StorageConnection"} {
		props := schemas[name]["properties"].(obj)
		for _, private := range []string{"options", "payload", "checkpoint", "token"} {
			if props[private] != nil {
				t.Fatalf("%s exposes %s", name, private)
			}
		}
	}
}
