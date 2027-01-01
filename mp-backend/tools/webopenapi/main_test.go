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
	for _, p := range []string{"/attachments", "/attachments/{id}", "/attachments/{id}/crop", "/attachments/{id}/info", "/profile/avatar", "/profile/avatar/{id}", "/documents/convert", "/expressions/functions", "/iam/auth", "/admin/metadata", "/admin/environment", "/admin/acl/{object}", "/admin/acl/roles/{key}", "/admin/acl/roles/{key}/copy", "/jobs/imports", "/admin/storage/assignments/{purpose}", "/records/{object}/drafts/{id}/save"} {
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
	if dump(op("/iam/entry-messages", "get")["security"]) != "[]" {
		t.Fatal("public messages require a session")
	}
	if dump(op("/iam/password/reset", "post")["security"]) != "[]" {
		t.Fatal("reset key redemption requires a session")
	}
	if list := dump(op("/admin/api-keys", "get")); !strings.Contains(list, "#/components/schemas/KeyPage") ||
		strings.Contains(list, "#/components/schemas/KeyGrant") || !strings.Contains(list, "search") {
		t.Fatal("missing integration list definition")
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
	t.Run("administrator installation variables", func(t *testing.T) {
		read := op("/admin/environment", "get")
		if !strings.Contains(dump(read["responses"]), "#/components/schemas/InstallationVariable") ||
			dump(read["security"]) != `[{"session":[]}]` || !strings.Contains(dump(schemas["InstallationVariable"]), "configured") {
			t.Fatal("missing administrator-only browser schema or secret state")
		}
		apply := schemas["InstallationVariable"]["properties"].(obj)["apply"].(obj)["enum"].([]string)
		if !slices.Contains(schemas["InstallationVariable"]["required"].([]string), "editable") {
			t.Fatal("browser needs the per-setting edit flag")
		}
		if slices.Contains(apply, "deployment") || !slices.Contains(apply, "address") {
			t.Fatal("expected a trusted origin change without external deployment controls")
		}
		changes := schemas["InstallationChanges"]["properties"].(obj)["changes"].(obj)
		names := changes["items"].(obj)["properties"].(obj)["name"].(obj)["enum"].([]string)
		for _, name := range []string{"DB_HOST", "DB_PORT", "DB_NAME", "DB_USER", "DB_PASSWORD", "REDIS_HOST", "REDIS_PORT", "REDIS_PASSWORD", "HTTP_TRUSTED_ORIGIN",
			"HTTP_TRUSTED_PROXY", "MAX_UPLOAD_SIZE_MIB", "SESSION_TTL_MINUTES", "SESSION_IDLE_MINUTES", "SESSION_SLIDING_EXPIRATION", "MP_KANBAN_IN_REQUIRED", "MP_KANBAN_OUT_REQUIRED", "MP_KANBAN_IN_COND", "MP_KANBAN_OUT_COND", "MP_KANBAN_IN_AUTO", "MP_KANBAN_OUT_AUTO", "MP_KANBAN_TRANS",
			"LOGIN_ACCOUNT_ATTEMPTS", "LOGIN_IP_INITIAL_ATTEMPTS", "LOGIN_IP_AFTER_HOUR_ATTEMPTS", "LOGIN_IP_AFTER_DAY_ATTEMPTS"} {
			if !slices.Contains(names, name) || changes["maxItems"] != len(names) {
				t.Fatalf("incomplete batch contract for %s", name)
			}
		}
		item := changes["items"].(obj)
		for _, name := range names {
			if !strings.HasPrefix(name, "MP_KANBAN_") {
				continue
			}
			matched := false
			for _, rule := range item["allOf"].([]obj) {
				if rule["if"].(obj)["properties"].(obj)["name"].(obj)["const"] == name {
					matched = dump(rule["then"].(obj)["properties"].(obj)["value"].(obj)["enum"]) == `["true","false"]`
				}
			}
			if !matched || item["properties"].(obj)["value"].(obj)["type"] != "string" {
				t.Errorf("%s must accept only boolean strings", name)
			}
		}
		save := op("/admin/environment", "put")
		if dump(save["security"]) != `[{"csrf":[],"session":[]}]` ||
			!strings.Contains(dump(save["requestBody"]), "InstallationChanges") ||
			!strings.Contains(dump(save["responses"]), "409") ||
			!strings.Contains(dump(save["responses"]), "202") ||
			!strings.Contains(dump(save["responses"]), "loginOrigin") ||
			!strings.Contains(dump(read["responses"]), "X-Settings-Login-Origin") ||
			!strings.Contains(dump(schemas["InstallationChanges"]), "WORKFLOW_HTTP_ORIGINS") ||
			!strings.Contains(dump(schemas["InstallationVariable"]), "original") ||
			!strings.Contains(dump(read["responses"]), "X-Settings-Failure") ||
			!strings.Contains(dump(read["responses"]), "ETag") ||
			!strings.Contains(dump(schemas["InstallationVariable"]), "oauthReady") {
			t.Fatal("missing versioned installation settings update")
		}
	})
	t.Run("catalog option commands", func(t *testing.T) {
		for _, name := range []string{"Publication", "PreviewDefinitions"} {
			if dump(schemas[name]["properties"].(obj)["catalogOptions"]) != dump(ref("CatalogOptionEdits")) {
				t.Fatal(name)
			}
		}
		route := op("/options", "post")
		if !strings.Contains(dump(route["requestBody"]), "CreateOption") || !strings.Contains(dump(route["responses"]), "CreatedOption") ||
			!slices.Contains(schemas["CreateOption"]["required"].([]string), "field") || schemas["CreateOption"]["properties"].(obj)["catalogId"] != nil ||
			schemas["CreatedOption"]["properties"].(obj)["options"] == nil {
			t.Fatal(route)
		}
	})
	t.Run("shared tags", func(t *testing.T) {
		search := op("/search", "post")
		if !strings.Contains(dump(search["requestBody"]), "TagSearch") || !strings.Contains(dump(search["requestBody"]), "RecordSearch") ||
			schemas["PublicTagCatalog"] != nil || schemas["PublicTagSearch"] != nil || schemas["PublicTagName"] != nil ||
			dump(schemas["TagSearch"]["properties"].(obj)["tag"]) != dump(ref("OptionKey")) ||
			schemas["TagSearch"]["properties"].(obj)["cursor"] == nil || schemas["SearchPage"]["properties"].(obj)["nextCursor"] == nil {
			t.Fatal("missing tag search or continuation", search)
		}
		for _, tc := range []struct{ method, body, result string }{
			{"get", "", "TagCatalog"}, {"post", "CreateTag", "CreatedTag"}, {"put", "TagCatalogChange", "TagCatalog"},
		} {
			route := op("/tags", tc.method)
			responses := route["responses"].(obj)
			security := route["security"].([]obj)[0]
			if security["session"] == nil || responses["403"] == nil ||
				dump(responses["200"].(obj)["content"]) != dump(jsonContent(ref(tc.result))) {
				t.Fatal(tc, route)
			}
			if tc.body == "" {
				if route["requestBody"] != nil || security["csrf"] != nil {
					t.Fatal(tc, route)
				}
			} else if security["csrf"] == nil || responses["409"] == nil ||
				dump(route["requestBody"].(obj)["content"]) != dump(jsonContent(ref(tc.body))) {
				t.Fatal(tc, route)
			}
		}
		input := schemas["CreateTag"]
		properties := input["properties"].(obj)
		if input["additionalProperties"] != false || properties["draftRevision"] == nil || properties["draft"] != nil ||
			slices.Contains(input["required"].([]string), "draftRevision") || slices.Contains(input["required"].([]string), "locale") ||
			dump(properties["locale"].(obj)["enum"]) != `["ru","en"]` ||
			schemas["OptionKey"]["pattern"] != "^[A-Za-z][A-Za-z0-9_-]{0,62}$" ||
			!slices.Contains(schemas["CreatedTag"]["required"].([]string), "key") ||
			schemas["TagCatalogChange"]["properties"].(obj)["key"] != nil ||
			schemas["RecordSchema"]["properties"].(obj)["tagField"] == nil {
			t.Fatal("inconsistent tag creation or catalog schema")
		}
		for name, limit := range map[string]string{"TagLabels": "128", "OptionLabels": "120"} {
			for _, locale := range []string{"ru", "en"} {
				if dump(schemas[name]["properties"].(obj)[locale].(obj)["maxLength"]) != limit {
					t.Fatal("wrong translation limit", name, locale)
				}
			}
		}
		for _, name := range []string{"TagOption", "TagOptionInput"} {
			fields := schemas[name]["properties"].(obj)
			if fields["icon"] == nil || dump(fields["labels"]) != dump(ref("TagLabels")) || !strings.Contains(dump(fields["color"]), "neutral") {
				t.Fatal("missing tag presentation settings", name, fields)
			}
		}
		for _, name := range []string{"OptionCatalog", "OptionCatalogView", "CatalogChange"} {
			props := schemas[name]["properties"].(obj)
			if !strings.Contains(dump(props["key"]), "[a-zA-Z0-9_]{0,127}") || props["names"] == nil ||
				(props["multiUse"] != nil) != (name == "OptionCatalogView") ||
				(props["pipelineBound"] != nil) != (name == "OptionCatalogView") ||
				(props["readOnly"] != nil) != (name == "OptionCatalogView") {
				t.Fatal("invalid catalog key or usage projection", name, props)
			}
		}
	})
	t.Run("legacy restore conflicts", func(t *testing.T) {
		for _, action := range []string{"preview", "apply"} {
			response := op("/admin/imports/legacy/"+action, "post")["responses"].(obj)["409"]
			if !strings.Contains(dump(response), "LegacyConflict") {
				t.Fatal(action, response)
			}
		}
		for _, code := range []string{"import_conflict", "restore_already_applied", "restore_task_trash", "restore_not_empty", "restore_preview_stale", "restore_conflict"} {
			if !strings.Contains(dump(schemas["LegacyConflict"]), code) {
				t.Fatal(code, schemas["LegacyConflict"])
			}
		}
	})
	t.Run("legacy warning details", func(t *testing.T) {
		review := schemas["LegacyReview"]["properties"].(obj)
		if review["warnings"] == nil || !strings.Contains(dump(review["warningDetails"]), "LegacyWarningDetail") {
			t.Fatal("the legacy review must describe codes and diagnostic samples")
		}
		details := schemas["LegacyWarningDetail"]["properties"].(obj)
		if details["count"].(obj)["minimum"] != 1 || details["examples"].(obj)["maxItems"] != nil || details["examples"].(obj)["uniqueItems"] != true ||
			!strings.Contains(dump(schemas["LegacyWarningLocation"]), "currentColumn") {
			t.Fatal(details)
		}
	})
	t.Run("delegated workspace actions", func(t *testing.T) {
		if !strings.Contains(dump(schemas["WorkspaceState"]), "adminActions") || strings.Contains(dump(schemas["ThemeState"]), "adminActions") {
			t.Fatal("missing or misplaced delegation hints")
		}
		admin := schemas["WorkspaceState"]["properties"].(obj)["adminActions"].(obj)["properties"].(obj)
		for _, resource := range []string{"catalogs", "localization", "outgoing"} {
			if admin[resource] == nil || dump(admin[resource].(obj)["items"].(obj)["enum"]) != dump([]string{"read", "update"}) {
				t.Fatal("missing delegated section", resource)
			}
		}
		if !strings.Contains(dump(schemas["RoleDefinition"]), "settings") || !strings.Contains(dump(schemas["RoleSection"]), "denyUpdate") {
			t.Fatal("role settings must describe inheritance and explicit restrictions")
		}
		for resource, action := range map[string]string{"users": "read", "groups": "read", "roles": "read", "sharedFilters": "update"} {
			allowed := admin[resource].(obj)["items"].(obj)["enum"]
			if dump(allowed) != dump([]string{action}) {
				t.Fatal(resource, allowed)
			}
		}
	})
	t.Run("trash summary", func(t *testing.T) {
		trash := op("/trash", "get")
		if dump(trash["security"]) != `[{"session":[]}]` || !strings.Contains(dump(trash["responses"]), "TrashSummary") ||
			!strings.Contains(dump(schemas["TrashSummary"]), "TrashCount") ||
			schemas["TrashCount"]["properties"].(obj)["total"].(obj)["minimum"] != 1 || strings.Contains(string(raw), `"/api/v1/trash"`) {
			t.Fatal("expected browser-only positive trash counts")
		}
	})
	t.Run("deferred browser update", func(t *testing.T) {
		batch := op("/records/{object}/bulk", "post")
		if !strings.Contains(dump(batch["requestBody"]), "BrowserBatchCommand") || !strings.Contains(dump(schemas["BrowserBatchCommand"]), "runAt") ||
			strings.Contains(dump(schemas["BatchCommand"]), "runAt") || !strings.Contains(dump(schemas["JobRun"]), "runAt") ||
			!strings.Contains(dump(schemas["JobRun"]), "canCancel") {
			t.Fatal("missing or misplaced browser start time")
		}
	})
	t.Run("administrator audit", func(t *testing.T) {
		audit := op("/admin/audit", "get")
		if dump(audit["security"]) != `[{"session":[]}]` || !strings.Contains(dump(audit["responses"]), "HistoryPage") ||
			!strings.Contains(dump(audit["parameters"]), "recordId") || strings.Contains(string(raw), "/admin/audit") {
			t.Fatal("expected browser-only authorized history projection")
		}
	})
	t.Run("share a personal view", func(t *testing.T) {
		if !strings.Contains(dump(op("/records/{object}/views/{id}", "put")["summary"]), "authorized scope change") {
			t.Fatal("browser view replacement must document authorized scope changes")
		}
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
		snapshot := op("/live/snapshot", "post")
		if !strings.Contains(dump(snapshot["requestBody"]), "LiveSnapshot") || !strings.Contains(dump(snapshot["responses"]), "LiveFrame") || dump(snapshot["security"]) != `[{"csrf":[],"session":[]}]` {
			t.Fatal("missing authorized snapshot contract")
		}
		socket := dump(op("/live", "get")["x-websocket"])
		for _, name := range []string{"LiveSubscribe", "LiveFocus", "LiveReselect", "LiveFrame", "LiveUnsubscribe"} {
			if !strings.Contains(socket, dump(ref(name))) {
				t.Errorf("missing WebSocket message %s", name)
			}
		}
		for name, keys := range map[string][]string{
			"LiveSnapshot":     {"object", "query", "id"},
			"LiveSubscribe":    {"stream", "csrfToken", "after", "query"},
			"ListContinuation": {"fields", "cursor", "includeRuleStates", "sort", "filter"},
			"LiveQuery":        {"fields", "relatedFields", "cursor", "offset", "includeTotal", "watchContinuation"},
			"LiveReselect":     {"stream", "query"},
			"LiveFrame":        {"stream", "cursor", "changes", "relations", "selection", "page"},
			"LivePage":         {"items", "order", "extend", "nextCursor", "total"},
		} {
			props, _ := schemas[name]["properties"].(obj)
			for _, key := range keys {
				if props[key] == nil {
					t.Errorf("missing %s.%s", name, key)
				}
			}
		}
		settings := dump(schemas["LiveFrame"]["properties"].(obj)["settings"])
		if !strings.Contains(settings, `"tasks"`) || !strings.Contains(settings, `"taskLists"`) {
			t.Fatal("missing task workspace signals", settings)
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
		query := dump(op("/records/{object}/query", "post")["requestBody"])
		if !strings.Contains(query, dump(ref("ListContinuation"))) || !strings.Contains(query, dump(ref("RecordQuery"))) ||
			schemas["RecordQuery"]["properties"].(obj)["includeRuleStates"] != nil {
			t.Error("only the browser continuation can request rule states", query)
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
	checkProjection := func(query any, related bool) {
		t.Helper()
		wire := dump(query)
		if !strings.Contains(wire, "#/components/schemas/RecordQuery") || strings.Contains(wire, `"relatedFields":false`) == related {
			t.Errorf("expected related fields support %t for %s", related, wire)
		}
	}
	checkProjection(schemas["BoardQuery"]["properties"].(obj)["query"], true)
	source := schemas["CalendarQuery"]["properties"].(obj)["sources"].(obj)["items"].(obj)
	checkProjection(source["properties"].(obj)["query"], false)
	if dump(schemas["DatasetQuery"]["not"]) != `{"required":["membersOf","recordId"]}` {
		t.Fatal("recordId and membersOf must be mutually exclusive")
	}
	foundPipeline := false
	for _, branch := range schemas["DatasetQuery"]["oneOf"].([]any) {
		props := branch.(obj)["properties"].(obj)
		if props["recordId"] == nil {
			t.Fatal("card dataset requires a recordId option", props)
		}
		if metric, ok := props["pipelineMetric"].(obj); ok {
			foundPipeline = true
			if props["measures"] != nil || props["groupBy"] != nil || !slices.Contains(metric["required"].([]string), "operation") ||
				!slices.Contains(metric["required"].([]string), "field") {
				t.Fatal("invalid pipeline metric", props)
			}
		}
		source, ok := props["membersOf"].(obj)
		kind := props["kind"].(obj)["const"]
		checkProjection(props["query"], kind == "records")
		if ok != (kind == "metric" || kind == "chart" || kind == "records") {
			t.Fatal("only ordinary charts, metrics and records accept membersOf", props)
		}
		if ok {
			for _, name := range []string{"object", "id", "version", "field"} {
				if source["additionalProperties"] != false || !slices.Contains(source["required"].([]string), name) {
					t.Fatal("incomplete membership constraint", source)
				}
			}
		}
	}
	foundTotal, foundChart, foundVisits := false, false, false
	for _, branch := range schemas["DatasetPage"]["oneOf"].([]any) {
		groups, ok := branch.(obj)["properties"].(obj)["groups"].(obj)
		if !ok {
			continue
		}
		group := groups["items"].(obj)["properties"].(obj)
		if group["drilldown"] != nil {
			continue
		}
		keys := group["keys"].(obj)
		if branch.(obj)["properties"].(obj)["historyAvailable"] != nil {
			foundVisits = true
			required := branch.(obj)["required"].([]string)
			if !slices.Contains(required, "historyAvailable") || !slices.Contains(required, "historyComplete") ||
				keys["maxItems"] != 1 || group["values"].(obj)["maxItems"] != 1 {
				t.Fatal("history aggregates must report coverage and one measure per stage", branch)
			}
			continue
		}
		switch {
		case keys["maxItems"] == 0 && groups["minItems"] == 1 && groups["maxItems"] == 1:
			foundTotal = true
		case keys["minItems"] == 1 && keys["maxItems"] == 4 && groups["minItems"] == 1 && groups["maxItems"] == 200:
			foundChart = true
		default:
			t.Fatal("invalid scoped group", group)
		}
	}
	if !foundTotal || !foundChart || !foundVisits || !foundPipeline {
		t.Fatal("missing relation, record or history dataset contract")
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
	for _, path := range []string{"/actions", "/actions/{key}/preview", "/actions/{key}/run", "/workflow-runs", "/workflow-runs/{id}", "/workflow-runs/{id}/cancel", "/workflow-runs/{id}/retry", "/workflow-runs/{id}/answer", "/workflow-tasks/{id}/cancel", "/workflow-inbox", "/admin/workflow-assignments", "/admin/workflow-actions", "/admin/workflow-actions/{key}", "/admin/workflows", "/admin/workflows/{key}", "/admin/workflows/{key}/publish", "/admin/outgoing/preview", "/admin/outgoing/test"} {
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
	// The outgoing editor uses the same automatic trigger contract. Only a
	// published workflow may expose an incoming integration key.
	for _, name := range []string{"CreateOutgoing", "EditOutgoing", "OutgoingRule", "PreviewOutgoing", "TestOutgoing"} {
		fields := schemas[name]["properties"].(obj)
		trigger := dump(fields["trigger"])
		if strings.Contains(trigger, "webhookKey") || !strings.Contains(dump(fields["scope"]), `"object"`) || !strings.Contains(dump(fields["scope"]), `"global"`) || fields["parameters"] == nil || dump(fields["actionKey"]) != dump(ref("WorkflowKey")) {
			t.Errorf("wrong launch scope in %s", name)
		}
		for _, key := range []string{"conditions", "beforeFilter", "relationKey", "assigned", "task_completed", "pipeline", "dateField", "cron", "startAt"} {
			if !strings.Contains(trigger, `"`+key+`"`) {
				t.Errorf("%s trigger omitted %s", name, key)
			}
		}
	}
	// Browser workflow projections add controls for human interaction.
	for name, extra := range map[string]obj{
		"WorkflowEntry":  {"diagnostic": ref("DiagnosticEvent"), "nodeLabel": obj{"type": "string"}, "nodeKind": obj{"type": "string"}},
		"WorkflowLaunch": {"inline": obj{"type": "boolean"}},
		"WorkflowRun": {"taskId": ref("RecordId"), "waitRevision": ref("RecordVersion"), "task": ref("WorkflowTask"), "approval": obj{"type": "boolean"}, "result": obj{}, "root": ref("RecordId"), "delivery": obj{"type": "string", "enum": []string{"task", "inline"}},
			"processLabel": obj{"type": "string"}, "nodeLabel": obj{"type": "string"}, "nodeKind": obj{"type": "string"}, "recordLabel": obj{"type": "string"},
			"actorLabel": obj{"type": "string"}, "canControl": obj{"type": "boolean"},
			"taskMove": obj{"type": "object", "additionalProperties": false, "required": []string{"field"}, "properties": obj{
				"field": obj{"type": "string", "enum": []string{"outcome", "taskTypeId", "listId", "stageId", "resourceId"}}, "boardId": ref("RecordId")}}},
		"WorkflowInput": {"inputBindings": obj{
			"type": "object", "minProperties": 1, "maxProperties": 128, "propertyNames": ref("WorkflowKey"),
			"additionalProperties": obj{"type": "object", "additionalProperties": false, "required": []string{"expression"},
				"properties": obj{"expression": obj{"type": "string", "minLength": 1}}},
		}},
		"WorkflowAction": {"button": ref("WorkflowButton"), "inline": obj{"type": "boolean"}, "outgoing": obj{"type": "boolean"}, "disabled": obj{"type": "boolean"}},
		"WorkflowParameter": {"label": obj{"type": "string", "maxLength": 120}, "target": obj{"type": "string"},
			"component": obj{"type": "string", "enum": []string{"currency", "duration", "email", "long_text", "multi_email", "multi_phone", "multi_url", "phone", "rich_text", "short_text", "string_array", "url"}},
			"options":   obj{"type": "array", "maxItems": 100, "uniqueItems": true, "items": obj{"type": "string", "maxLength": 200}},
			"columns":   obj{"type": "object", "maxProperties": 4, "propertyNames": ref("WorkflowKey"), "additionalProperties": ref("WorkflowParameter")}},
	} {
		var expected obj
		if err := json.Unmarshal([]byte(dump(public.Components.Schemas[name])), &expected); err != nil {
			t.Fatal(err)
		}
		props := expected["properties"].(obj)
		for key, field := range extra {
			if props[key] != nil {
				t.Fatalf("unexpected integration property %s.%s", name, key)
			}
			props[key] = field
		}
		if dump(schemas[name]) != dump(expected) {
			t.Errorf("inconsistent workflow projection %s", name)
		}
	}
	receipt := schemas["WorkflowReceipt"]["properties"].(obj)["launches"].(obj)
	if dump(receipt["minItems"]) != "1" || dump(receipt["items"]) != dump(ref("WorkflowLaunch")) {
		t.Fatal("browser must know the actual destination of a single launch")
	}
	for _, name := range []string{"WorkflowIssue", "WorkflowActions", "WorkflowPreview"} {
		if schemas[name] == nil || dump(schemas[name]) != dump(public.Components.Schemas[name]) {
			t.Errorf("inconsistent workflow schema %s", name)
		}
	}
	for _, name := range []string{"ManagedAction", "SaveAction"} {
		if schemas[name]["oneOf"] != nil || dump(schemas[name]["not"]) != `{"required":["process","outgoingId"]}` {
			t.Errorf("%s must allow independent actions and reject simultaneous fixed targets", name)
		}
	}
	if dump(schemas["WorkflowButton"]["properties"].(obj)["placement"]) != dump(obj{"type": "string", "enum": []string{"toolbar", "menu"}}) {
		t.Fatal("workflow button must describe supported placements")
	}
	if dump(schemas["WorkflowDefinition"]["properties"].(obj)["actionKey"]) != dump(ref("WorkflowKey")) {
		t.Error("missing action trigger in workflow definition")
	}
	for _, name := range []string{"WorkflowDefinition", "WorkflowNode", "WorkflowButton", "WorkflowTask", "WorkflowCommand", "WorkflowBinding", "WorkflowDraft", "WorkflowDraftPage", "WorkflowRunPage", "WorkflowInbox", "WorkflowAnswer", "ManagedAction", "ManagedActionPage", "SaveAction", "SaveWorkflow", "PublishWorkflow"} {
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
	props := schemas["Record"]["properties"].(obj)
	if dump(props["workflowTask"]) != dump(obj{"type": "object", "additionalProperties": false, "properties": obj{"runId": ref("RecordId"), "canCancel": obj{"type": "boolean"}}}) || public.Components.Schemas["Record"]["properties"].(obj)["workflowTask"] != nil {
		t.Fatal("workflow assignment controls must be browser-only")
	}
	delete(props, "workflowTask")
	for _, name := range []string{"CreateRecord", "UpdateRecord", "Record"} {
		properties := schemas[name]["properties"].(obj)
		if dump(properties["columnRules"]) != dump(ref("TaskColumnRules")) || public.Components.Schemas[name]["properties"].(obj)["columnRules"] != nil {
			t.Fatalf("expected browser-only column rules in %s", name)
		}
		delete(properties, "columnRules")
	}
	for _, name := range []string{"CreateRecord", "UpdateRecord", "TaskRebooking", "ImageVariant", "RecordSearch", "Record", "RelatedFields", "RelatedFieldPath", "RelatedValues", "RecordQuery", "TrashedRow", "RelationAccess", "FieldIssue", "VersionedID", "DuplicateRequest", "DuplicateMatch", "DuplicateMatches", "MergeCommand", "MergeResult", "QueryFilter", "RecordAttributeDescription", "LifecyclePreview", "ObjectCatalog", "RowCapabilities", "BatchCommand", "BatchResult", "RecordSelection", "TrashPage", "EmptyTrashCommand", "RecordIndexes", "RecordFieldIndex", "IndexGroupId", "RecordCompositeIndex", "ViewPreferences"} {
		if schemas[name] == nil || dump(schemas[name]) != dump(public.Components.Schemas[name]) {
			t.Fatalf("browser and public schemas diverge for %s", name)
		}
	}
	for _, name := range []string{"ViewSpec", "ReplaceView", "SavedView", "ViewList"} {
		props := schemas[name]["properties"].(obj)
		publicProps := public.Components.Schemas[name]["properties"].(obj)
		onlyBrowser := []string{"display", "taskBoard", "builtin"}
		if name == "ViewList" {
			onlyBrowser = []string{"unavailable"}
		}
		for _, field := range onlyBrowser {
			if props[field] == nil || publicProps[field] != nil {
				t.Fatalf("expected browser-only view property %s.%s", name, field)
			}
			delete(props, field)
		}
		if dump(schemas[name]) != dump(public.Components.Schemas[name]) {
			t.Fatalf("browser and public schemas diverge for %s", name)
		}
	}
	t.Run("browser search pagination", func(t *testing.T) {
		fields := schemas["GroupedSearch"]["properties"].(obj)
		page := schemas["SearchPage"]["properties"].(obj)
		hit := page["items"].(obj)["items"].(obj)["properties"].(obj)
		if fields["phone"] == nil || hit["snippet"] == nil || strings.Contains(dump(public.Components.Schemas["SearchPage"]), "snippet") {
			t.Fatal("missing browser-only phone input or match snippet")
		}
		if fields["offset"] == nil || fields["object"] == nil || fields["group"] == nil || fields["search"] == nil || fields["tag"] == nil ||
			schemas["SearchPage"]["properties"].(obj)["totals"] == nil || public.Components.Schemas["GroupedSearch"] != nil {
			t.Fatal("missing browser-only grouped search contract")
		}
		request := schemas["SearchSnapshotRequest"]["properties"].(obj)
		snapshot := schemas["SearchSnapshot"]["properties"].(obj)
		if request["group"].(obj)["const"] != "snapshot" || request["limit"] != nil || request["offset"] != nil ||
			snapshot["items"].(obj)["maxItems"] != nil || page["items"].(obj)["maxItems"] == nil ||
			public.Components.Schemas["SearchSnapshotRequest"] != nil || public.Components.Schemas["SearchSnapshot"] != nil {
			t.Fatal("the full browser snapshot must be separate from paged and public search")
		}
	})
	validate := op("/records/{object}/{id}/validate", "post")
	check := schemas["ValidateRecord"]
	if !strings.Contains(dump(validate["requestBody"]), "ValidateRecord") || check["additionalProperties"] != false ||
		dump(check["required"]) != `["version","values"]` || len(check["properties"].(obj)) != 3 ||
		check["properties"].(obj)["related"] == nil || public.Components.Schemas["ValidateRecord"] != nil {
		t.Fatal("validation accepts only version, values and related records", validate, check)
	}
	copyRole := op("/admin/acl/roles/{key}/copy", "post")
	if !strings.Contains(dump(copyRole["requestBody"]), "RoleCopy") || dump(copyRole["security"]) != `[{"csrf":[],"session":[]}]` ||
		!strings.Contains(dump(copyRole["responses"].(obj)["201"]), "RecordId") || copyRole["responses"].(obj)["409"] == nil ||
		dump(schemas["RoleCopy"]["required"]) != `["revision","key","name"]` || schemas["RoleCopy"]["additionalProperties"] != false ||
		public.Components.Schemas["RoleCopy"] != nil {
		t.Fatal("missing browser role copy contract", copyRole)
	}
	readRole := dump(op("/admin/acl/roles/{key}", "get")["responses"])
	saveRole := dump(op("/admin/acl/roles/{key}", "put")["requestBody"])
	if !strings.Contains(readRole, "RoleInspection") || !strings.Contains(saveRole, "RoleChange") ||
		strings.Contains(saveRole, "RoleInspection") || !strings.Contains(dump(schemas["RoleInspection"]), "availableScopes") {
		t.Fatal("role projection and write contracts must be distinct")
	}
	for _, name := range []string{"RoleInspection", "RoleChange"} {
		if !strings.Contains(dump(schemas[name]), "RoleDefinition") || !strings.Contains(dump(schemas[name]), "policies") {
			t.Fatalf("missing shared definition or object grants in %s", name)
		}
	}
	for _, name := range []string{"RoleDefinition", "ObjectPolicy", "RoleInspection", "RoleChange"} {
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
	policy := editor["properties"].(obj)["kanban"].(obj)["properties"].(obj)
	if policy["exitConditions"] == nil || policy["transitions"] == nil {
		t.Fatal("missing kanban capabilities")
	}
	for _, side := range []string{"entry", "exit"} {
		conditions := schemas["TaskColumnRules"]["properties"].(obj)[side].(obj)
		if dump(conditions["items"]) != dump(ref("TaskColumnCondition")) {
			t.Fatal("missing task column conditions", side)
		}
	}
	for _, term := range []string{"parentTask", "subtasks", "exists", "QueryFilter", "TaskColumnCondition"} {
		if !strings.Contains(dump(schemas["TaskColumnCondition"]), term) || strings.Contains(dump(schemas["QueryFilter"]), "exists") {
			t.Fatal("relation predicates must be confined to the task column editor", term)
		}
	}
	destinations := schemas["TaskColumnRules"]["properties"].(obj)["disabledTargets"].(obj)
	if destinations["uniqueItems"] != true || destinations["items"].(obj)["format"] != "uuid" {
		t.Fatal("expected unique destination column ids")
	}
	delete(editor["properties"].(obj), "kanban")
	delete(editor["properties"].(obj), "validation")
	if field, ok := editor["properties"].(obj)["descriptionField"].(obj); !ok || field["const"] != "description" {
		t.Fatal("missing browser description field")
	}
	delete(editor["properties"].(obj), "descriptionField")
	schedule := editor["properties"].(obj)["schedule"].(obj)
	if schedule["additionalProperties"] != false || schedule["minProperties"] != 1 {
		t.Fatal("expected a nonempty schedule mapping")
	}
	for _, key := range []string{"start", "end", "duration", "allDay", "deadline"} {
		if field := schedule["properties"].(obj)[key].(obj); field["type"] != "string" {
			t.Errorf("missing schedule field key for %s", key)
		}
	}
	if schemas["RecordFieldDescription"]["properties"].(obj)["componentOnly"].(obj)["type"] != "boolean" ||
		public.Components.Schemas["RecordFieldDescription"]["properties"].(obj)["componentOnly"] != nil {
		t.Fatal("componentOnly must be browser-only")
	}
	if field, ok := schemas["RecordFieldDescription"]["properties"].(obj)["inverseField"].(obj); !ok || field["type"] != "string" ||
		public.Components.Schemas["RecordFieldDescription"]["properties"].(obj)["inverseField"] != nil {
		t.Fatal("inverseField must be a browser-only field key")
	}
	fields := schemas["RecordFieldDescription"]["properties"].(obj)
	targets, _ := fields["createTargets"].(obj)
	editable, _ := fields["allowCreateEditable"].(obj)
	if targets["type"] != "array" || targets["minItems"] != nil || targets["items"].(obj)["type"] != "string" ||
		editable["type"] != "boolean" || public.Components.Schemas["RecordFieldDescription"]["properties"].(obj)["createTargets"] != nil ||
		public.Components.Schemas["RecordFieldDescription"]["properties"].(obj)["allowCreateEditable"] != nil {
		t.Fatal("related creation choices must be browser-only and allow an empty set")
	}
	delete(editor["properties"].(obj), "schedule")
	if !strings.Contains(dump(editor["properties"].(obj)["taskFieldScopes"]), "additionalProperties") ||
		!strings.Contains(dump(schemas["ManagerObject"]), `"overrideSource"`) {
		t.Fatal("missing task field authoring contract")
	}
	delete(editor["properties"].(obj), "taskFieldScopes")
	if field, ok := editor["properties"].(obj)["observeView"].(obj); !ok || field["type"] != "boolean" {
		t.Fatal("missing card view signal")
	}
	delete(editor["properties"].(obj), "observeView")
	if field, ok := editor["properties"].(obj)["assigneeField"].(obj); !ok || field["type"] != "string" {
		t.Fatal("missing responsible user field")
	}
	delete(editor["properties"].(obj), "assigneeField")
	if view := op("/records/{object}/{id}/view", "post"); !strings.Contains(dump(view["parameters"]), "Idempotency-Key") || dump(view["security"]) != `[{"csrf":[],"session":[]}]` {
		t.Fatal(view)
	}
	views, ok := editor["properties"].(obj)["views"].(obj)
	if !ok {
		t.Fatal("missing browser view defaults")
	}
	for name, kind := range map[string]string{"historyEnabled": "boolean", "priorityEnabled": "boolean", "priorityField": "string"} {
		if setting, ok := views["properties"].(obj)[name].(obj); !ok || setting["type"] != kind {
			t.Errorf("missing browser setting %s (%s)", name, kind)
		}
	}
	delete(editor["properties"].(obj), "views")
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
		{"/admin/storage/connections/{id}/status", "get", "responses", "StorageProbe"},
		{"/admin/storage/oauth", "get", "responses", "StorageOAuthProvider"},
		{"/admin/storage/oauth/start", "post", "requestBody", "StorageOAuthStart"},
		{"/admin/storage/oauth/google_drive/callback", "get", "responses", "Location"},
		{"/admin/storage/oauth/yandex_disk/callback", "get", "responses", "Location"},
		{"/admin/storage/oauth/resume", "post", "responses", "StorageOAuthReturn"},
		{"/admin/storage/oauth/save", "post", "requestBody", "StorageOAuthSave"},
		{"/admin/storage/oauth/cancel", "post", "requestBody", "StorageOAuthCancel"},
		{"/admin/storage/folders/list", "post", "responses", "StorageFolderPage"}, {"/admin/storage/folders/create", "post", "requestBody", "StorageFolderCreate"},
		{"/admin/storage/assignments/{purpose}", "put", "requestBody", "StorageSelection"}, {"/admin/jobs/schedules", "post", "requestBody", "JobScheduleInput"},
		{"/admin/jobs/schedules/{id}", "patch", "requestBody", "JobScheduleTiming"}, {"/admin/jobs/schedules/{id}", "patch", "responses", "JobSchedule"},
	} {
		if got := dump(op(test.path, test.method)[test.field]); !strings.Contains(got, test.want) {
			t.Errorf("%s %s: %s", test.method, test.path, got)
		}
	}
	schemas := doc["components"].(map[string]map[string]obj)["schemas"]
	if !strings.Contains(dump(schemas["StorageOAuthProvider"]), "yandex_disk") {
		t.Fatal("missing Yandex sign-in")
	}
	for _, name := range []string{"StorageFolderList", "StorageFolderCreate"} {
		if !strings.Contains(dump(schemas[name]), "draftId") {
			t.Fatal("missing OAuth folder request", name)
		}
	}
	if got := dump(schemas["OwnedJobRun"]); !strings.Contains(got, "ImportRowFailure") || strings.Contains(dump(schemas["JobRun"]), "rowFailure") {
		t.Fatalf("wrong owner-only diagnostic schema: %s", got)
	}
	if got := dump(schemas["Draft"]); strings.Contains(got, "DraftVersionConflict") || !strings.Contains(got, "NewRelatedRecord") {
		t.Fatalf("draft must allow only new nodes: %s", got)
	}
	for path, change := range map[string]string{"/admin/metadata/catalogs": "CatalogChange", "/admin/metadata/localization": "TranslationChange"} {
		if !strings.Contains(dump(op(path, "get")["responses"]), "MetadataManager") || !strings.Contains(dump(op(path, "put")["requestBody"]), change) {
			t.Fatal("missing delegated projection", path)
		}
	}
	if !strings.Contains(dump(op("/admin/metadata", "get")["responses"]), "MetadataManager") ||
		!strings.Contains(dump(schemas["MetadataManager"]), "ManagerObject") ||
		!strings.Contains(dump(schemas["MetadataPreview"]), "ManagerObject") ||
		!strings.Contains(dump(schemas["ManagerObject"]), `"instance"`) {
		t.Fatal("metadata manager and preview must describe the same installation and factory objects")
	}
	if got := dump(schemas["MetadataChangeError"]); !strings.Contains(got, "MetadataIssue") {
		t.Fatalf("metadata change error lacks its issue schema: %s", got)
	}
	for _, name := range []string{"JobRun", "JobSchedule", "StorageConnection", "StorageProbe", "StorageOAuthReturn"} {
		props := schemas[name]["properties"].(obj)
		for _, private := range []string{"options", "payload", "checkpoint", "token"} {
			if props[private] != nil {
				t.Fatalf("%s exposes %s", name, private)
			}
		}
	}
}
