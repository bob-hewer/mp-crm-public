// Command webopenapi prints the browser API description without starting CRM.
package main

import (
	_ "embed"
	"encoding/json"
	"flag"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/api/web"
	"mpcrm/internal/config"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/preferences"
	"mpcrm/internal/core/records"
)

type obj = map[string]any

func main() {
	origin := flag.String("origin", "http://localhost:3300", "installation's configured trusted origin (used for cookie names)")
	flag.Parse()
	raw, err := os.ReadFile("internal/api/v1/openapi.json")
	if err == nil {
		var doc obj
		doc, err = generate(*origin, raw)
		if err == nil {
			enc := json.NewEncoder(os.Stdout)
			enc.SetIndent("", "  ")
			err = enc.Encode(doc)
		}
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

//go:embed drafts.json
var draftContract []byte

type publicContract struct {
	Paths      map[string]map[string]obj
	Components map[string]map[string]obj
}

func generate(origin string, raw []byte) (obj, error) {
	u, e := url.Parse(origin)
	if e != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil || u.Scheme+"://"+u.Host != origin {
		return nil, fmt.Errorf("expected a trusted HTTP or HTTPS origin")
	}
	var shared publicContract
	if e := json.Unmarshal(raw, &shared); e != nil {
		return nil, e
	}
	if shared.Paths["/api/v1/records/{object}"] == nil {
		return nil, fmt.Errorf("missing shared record contract")
	}
	// Only the browser owns unsaved forms. Reuse shared record components
	// without publishing draft routes or draft query operands to integrations.
	var forms publicContract
	if err := json.Unmarshal(draftContract, &forms); err != nil {
		return nil, err
	}
	for key, methods := range forms.Paths {
		shared.Paths["/api/v1"+key] = methods
	}
	for kind, items := range forms.Components {
		for name, item := range items {
			shared.Components[kind][name] = item
		}
	}
	source := shared.Components["schemas"]["QuerySource"]
	source["properties"].(obj)["draftRevision"] = ref("DraftRevision")
	source["description"] = "Use a saved ID or the exact revision of a private new form."
	rt := web.NewRouter(origin, web.Providers{RecordAPI: new(recordhttp.Handler)})
	session, challenge := rt.CredentialCookieNames()
	components := map[string]map[string]obj{
		"securitySchemes": {
			"session":   {"type": "apiKey", "in": "cookie", "name": session},
			"challenge": {"type": "apiKey", "in": "cookie", "name": challenge},
			"csrf":      {"type": "apiKey", "in": "header", "name": "X-CSRF-Token"},
		},
		"schemas": browserSchemas(),
	}
	for name, schema := range sheetSchemas() {
		components["schemas"][name] = schema
	}
	for name, schema := range jobAndStorageSchemas() {
		components["schemas"][name] = schema
	}
	shared.Components["schemas"]["BrowserBatchCommand"] = browserBatch()
	for name, schema := range themeSchemas() {
		components["schemas"][name] = schema
	}
	live := liveSchemas(shared.Components["schemas"]["RecordQuery"])
	for _, schemas := range []map[string]obj{credentialSchemas(), profileSchemas(), collaborationSchemas(), pushSchemas(), webhookSchemas(), live} {
		for name, schema := range schemas {
			components["schemas"][name] = schema
		}
	}
	for name, schema := range workflowSchemas(shared.Components["schemas"]) {
		shared.Components["schemas"][name] = schema
	}
	for name, schema := range taskSchemas(shared.Components["schemas"]["RecordQuery"]) {
		shared.Components["schemas"][name] = schema
	}
	for name, schema := range transferSchemas() {
		shared.Components["schemas"][name] = schema
	}
	extendEditorSchemas(shared.Components["schemas"])
	extendTagSchemas(shared.Components["schemas"])
	shared.Components["responses"]["SearchPage"] = obj{
		"description": "A search page or a complete browser snapshot with both totals.",
		"content":     jsonContent(obj{"anyOf": []any{ref("SearchPage"), ref("SearchSnapshot")}}),
	}
	// Board and assignee pickers accept task placement. Tag and option creation
	// above reuse just the saved or draft card identity.
	source["properties"].(obj)["taskPlacement"] = ref("TaskBoardPlacement")
	shared.Components["responses"]["RecordSchema"]["headers"] = editorHeaders()
	for name, schema := range planningSchemas() {
		shared.Components["schemas"][name] = schema
	}
	for name, schema := range presentationSchemas() {
		shared.Components["schemas"][name] = schema
	}
	for name, schema := range attachmentTreeSchemas() {
		shared.Components["schemas"][name] = schema
	}
	for name, schema := range documentSchemas() {
		shared.Components["schemas"][name] = schema
	}
	paths := obj{}
	operations := slices.Concat(browserOperations, presentationEndpoints(), planningEndpoints(), editorEndpoints(), transferEndpoints(), taskEndpoints(), workflowEndpoints(), credentialEndpoints(), avatarEndpoints(), documentEndpoints(), profileEndpoints(), collaborationEndpoints(), pushEndpoints(), webhookEndpoints(), liveEndpoints())
	for _, r := range operations {
		path := "/api/web" + r.path
		if paths[path] == nil {
			paths[path] = obj{}
		}
		group := paths[path].(obj)
		method := strings.ToLower(r.method)
		if group[method] != nil {
			return nil, fmt.Errorf("duplicate %s %s", r.method, path)
		}
		group[method] = browserOperation(r)
	}
	for path, methods := range shared.Paths {
		if !sharedBrowserPath(path) {
			continue
		}
		group := obj{}
		for method, op := range methods {
			if op["x-integration-only"] == true {
				continue
			}
			// Shared handlers own inputs and successful responses. Authentication,
			// credential scopes and all error envelopes belong to each transport.
			out := obj{"summary": op["summary"], "operationId": op["operationId"], "parameters": op["parameters"]}
			if path == "/api/v1/records/{object}/views/{id}" && method == "put" {
				out["summary"] = "Replace a versioned view, including an authorized scope change"
			}
			if path == "/api/v1/attachments/{id}" && method == "get" {
				out["description"] = op["description"]
			}
			if path == "/api/v1/attachments" {
				out["description"] = "Use field=$comment with object and recordId for a discussion, or field=$avatar for your own picture. For regular fields recordId is optional."
				out["parameters"] = append(op["parameters"].([]any), obj{"in": "query", "name": "draftId", "schema": obj{"type": "string", "format": "uuid"}, "description": "The current creation form for this object. Mutually exclusive with recordId."})
				for _, param := range op["parameters"].([]any) {
					if param.(obj)["name"] == "object" {
						param.(obj)["required"] = false
					}
				}
			}
			if body, ok := op["requestBody"]; ok {
				out["requestBody"] = body
			}
			if path == "/api/v1/search" && method == "post" {
				out["summary"] = "Search accessible titles, selected fields or a system tag"
				out["description"] = "Use search for titles and selected field content, or tag for an exact system tag key. Title results come first. Other results include a readable match snippet. Use group snapshot for one complete result with both counts and no pagination or images (100 MiB maximum). The other groups return a counted page. All groups except all include updatedAt when readable. Ungrouped tag results use a cursor."
				out["requestBody"] = obj{"required": true, "content": jsonContent(obj{"oneOf": []any{ref("RecordSearch"), ref("TagSearch"), ref("GroupedSearch"), ref("SearchSnapshotRequest")}})}
			}
			if path == "/api/v1/records/{object}/query" && method == "post" {
				out["requestBody"] = obj{"required": true, "content": jsonContent(obj{"oneOf": []any{ref("RecordQuery"), ref("ListContinuation")}})}
			}
			if path == "/api/v1/records/{object}/bulk" && method == "post" {
				out["requestBody"] = obj{"required": true, "content": jsonContent(ref("BrowserBatchCommand"))}
			}
			responses := obj{}
			from, ok := op["responses"].(obj)
			if !ok {
				return nil, fmt.Errorf("missing responses at %s %s", method, path)
			}
			for code, val := range from {
				if strings.HasPrefix(code, "2") {
					responses[code] = val
				} else {
					responses[code] = webError(code)
				}
			}
			if path == "/api/v1/records/{object}/schema" && method == "get" {
				params, _ := out["parameters"].([]any)
				out["parameters"] = editorCache(append(params, obj{"in": "query", "name": "fields", "description": "Comma-separated keys plus their accessible local dependencies. Omit for the full schema.", "schema": obj{"type": "string"}}), responses)
			}
			out["responses"] = responses
			secure(out, method, "/records")
			group[method] = out
		}
		if len(group) > 0 {
			paths["/api/web"+strings.TrimPrefix(path, "/api/v1")] = group
		}
	}
	if err := copyReferences(paths, components, shared.Components); err != nil {
		return nil, err
	}
	if err := copyReferences(components["schemas"]["WebError"], components, shared.Components); err != nil {
		return nil, err
	}
	for path, group := range paths {
		if err := verifyMethods(rt, strings.TrimPrefix(path, "/api/web"), group.(obj)); err != nil {
			return nil, err
		}
	}
	return obj{"openapi": "3.1.0", "info": obj{"title": "MP CRM browser API", "version": "development", "description": "Browser requests other than GET, HEAD and OPTIONS require the configured trusted Origin (or same-origin Referer). Authorization headers are rejected. Record values depend on the active metadata and caller permissions. Storage provider options and record values depend on the selected adapter and object."}, "servers": []obj{{"url": origin}}, "paths": paths, "components": components}, nil
}

func sharedBrowserPath(path string) bool {
	switch path {
	case "/api/v1" + commentPath:
		// The browser owns its discussion contract, including attachment-only comments.
		return false
	case "/api/v1/attachments", "/api/v1/expressions/functions", "/api/v1/search", "/api/v1/records", "/api/v1/actions":
		return true
	}
	return strings.HasPrefix(path, "/api/v1/attachments/") || strings.HasPrefix(path, "/api/v1/records/") ||
		strings.HasPrefix(path, "/api/v1/actions/") || strings.HasPrefix(path, "/api/v1/workflow-runs/")
}

func secure(op obj, method, path string) {
	auth := obj{"session": []string{}}
	switch path {
	case "/iam/auth":
		op["security"] = []obj{{}, auth}
		return
	case "/iam/entry-messages", "/iam/register", "/iam/invitations/preview", "/iam/login/challenge", "/iam/password/reset":
		op["security"] = []obj{}
		return
	case "/iam/login":
		auth = obj{"challenge": []string{}}
	}
	if method != "get" {
		auth["csrf"] = []string{}
	}
	op["security"] = []obj{auth}
}

func verifyMethods(router http.Handler, template string, operations obj) error {
	const uuid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
	path := strings.NewReplacer("{id}", uuid, "{targetId}", uuid, "{commentId}", uuid, "{object}", "Account", "{targetObject}", "User", "{field}", "owner", "{purpose}", "files", "{group}", "bulk", "{key}", "general").Replace(template)
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("CHECK", path, nil))
	if w.Code != 405 {
		return fmt.Errorf("documented path %s not recognized by router (HTTP %d)", template, w.Code)
	}
	methods := strings.Split(w.Header().Get("Allow"), ", ")
	for m := range operations {
		if !slices.Contains(methods, strings.ToUpper(m)) {
			return fmt.Errorf("documented %s %s not allowed by router", m, template)
		}
	}
	for _, m := range methods {
		if m != "OPTIONS" && operations[strings.ToLower(m)] == nil {
			return fmt.Errorf("missing operation %s %s", m, template)
		}
	}
	return nil
}

// Follow local component references from the projected operations. This keeps
// the result standalone and excludes public API credentials and error schemas.
func copyReferences(value any, dst, src map[string]map[string]obj) error {
	switch v := value.(type) {
	case obj:
		if ref, ok := v["$ref"].(string); ok {
			p := strings.Split(ref, "/")
			if len(p) != 4 || p[0] != "#" || p[1] != "components" {
				return fmt.Errorf("unsupported reference %s", ref)
			}
			kind, key := p[2], p[3]
			if dst[kind][key] != nil {
				return nil
			}
			schema := src[kind][key]
			if schema == nil {
				return fmt.Errorf("missing component %s", ref)
			}
			if dst[kind] == nil {
				dst[kind] = map[string]obj{}
			}
			dst[kind][key] = schema
			return copyReferences(schema, dst, src)
		}
		for _, item := range v {
			if err := copyReferences(item, dst, src); err != nil {
				return err
			}
		}
	case []any:
		for _, item := range v {
			if err := copyReferences(item, dst, src); err != nil {
				return err
			}
		}
	}
	return nil
}

func webError(code string) obj {
	text := "Browser API error"
	if status, err := strconv.Atoi(code); err == nil {
		text = http.StatusText(status)
	}
	return obj{"description": text, "content": jsonContent(ref("WebError"))}
}
func ref(schema string) obj      { return obj{"$ref": "#/components/schemas/" + schema} }
func jsonContent(schema obj) obj { return obj{"application/json": obj{"schema": schema}} }

func browserSchemas() map[string]obj {
	str := obj{"type": "string"}
	stringsArray := obj{"type": "array", "items": str}
	object := func(required []string, properties obj) obj {
		return obj{"type": "object", "required": required, "properties": properties}
	}
	grant := object([]string{"roleId", "action", "scope"}, obj{"roleId": str, "action": str, "scope": str, "fields": stringsArray, "fieldAccess": obj{"type": "object"}, "attributeAccess": obj{"type": "object"}})
	grant["if"] = obj{"properties": obj{"action": obj{"const": metadata.ProtectedFieldsAction}}}
	grant["then"] = obj{"properties": obj{"scope": obj{"const": "all"}}, "maxProperties": 3, "description": "Unlock protected fields for ordinary authorized operations on this object. Omit the grant to disable it."}
	roleActions := obj{"type": "object", "additionalProperties": str, "properties": obj{metadata.ProtectedFieldsAction: obj{"type": "string", "enum": []string{"none", "all"}, "default": "none"}}}
	original := func(key string, value obj) obj {
		return obj{"type": "object", "additionalProperties": false, "required": []string{"source", key}, "properties": obj{
			"source": obj{"enum": []string{"process", "file", "default", "argument"}}, key: value,
		}}
	}
	whenSetting := func(name string, value obj) obj {
		return obj{
			"if":   obj{"properties": obj{"name": obj{"const": name}}},
			"then": obj{"properties": obj{"value": value}},
		}
	}
	editable := config.EditableSettings()
	return map[string]obj{
		"InstallationChanges": {
			"type": "object", "additionalProperties": false, "required": []string{"revision", "changes"},
			"properties": obj{
				"revision": obj{"type": "string", "description": "Opaque revision from the current ETag without quotes."},
				"changes": obj{"type": "array", "minItems": 1, "maxItems": len(editable), "items": obj{
					"type": "object", "additionalProperties": false, "required": []string{"name"},
					"properties": obj{
						"name":  obj{"enum": editable},
						"value": obj{"type": "string", "writeOnly": true},
						"reset": obj{"const": true},
					},
					"oneOf": []obj{{"required": []string{"value"}}, {"required": []string{"reset"}}},
					"allOf": []obj{
						whenSetting("WORKFLOW_HTTP_ORIGINS", obj{"description": "Comma-separated public HTTPS origins. Empty disables direct workflow requests."}),
						whenSetting("HTTP_TRUSTED_PROXY", obj{"description": "Immediate login proxy hostname or IP. Send the request through that proxy. Empty selects the direct peer."}),
						whenSetting("MP_KANBAN_IN_REQUIRED", obj{"enum": []string{"true", "false"}}),
						whenSetting("MP_KANBAN_OUT_REQUIRED", obj{"enum": []string{"true", "false"}}),
						whenSetting("MP_KANBAN_IN_AUTO", obj{"enum": []string{"true", "false"}}),
						whenSetting("MP_KANBAN_OUT_AUTO", obj{"enum": []string{"true", "false"}}),
						whenSetting("MP_KANBAN_IN_COND", obj{"enum": []string{"true", "false"}}),
						whenSetting("MP_KANBAN_OUT_COND", obj{"enum": []string{"true", "false"}}),
						whenSetting("MP_KANBAN_TRANS", obj{"enum": []string{"true", "false"}}),
						whenSetting("SESSION_SLIDING_EXPIRATION", obj{"enum": []string{"true", "false"}}),
						whenSetting("SESSION_TTL_MINUTES", obj{"pattern": "^[0-9]+$", "description": "1 to 153722867 minutes for new sessions."}),
						whenSetting("SESSION_IDLE_MINUTES", obj{"pattern": "^[0-9]+$", "description": "0 to 153722867 minutes. Reserved, no idle lock."}),
						whenSetting("MP_EXPRESSION_MAX_HOPS", obj{"pattern": "^[0-9]+$", "description": "Relationship hops from 0 through 2147483647. Applied after restart."}),
						whenSetting("MAX_UPLOAD_SIZE_MIB", obj{"pattern": "^[0-9]+$", "description": "1 to 8589934591 whole MiB per new file."}),
						{"if": obj{"properties": obj{"name": obj{"pattern": "^LOGIN_"}}},
							"then": obj{"properties": obj{"value": obj{"pattern": "^[0-9]+$", "description": "1 to 2147483647 failed attempts."}}}},
						{"if": obj{"properties": obj{"name": obj{"pattern": "_OAUTH_"}}},
							"then": obj{"properties": obj{"value": obj{"pattern": `^[!-~]{1,1024}$`}}}},
						{"if": obj{"properties": obj{"name": obj{"pattern": "^(DB_|REDIS_|HTTP_TRUSTED_ORIGIN$)"}}},
							"then": obj{"properties": obj{"value": obj{"minLength": 1, "description": "Use a prepared service or browser origin. CRM does not move data or change service credentials."}}}},
					},
				}},
			},
		},
		"InstallationVariable": {
			"type": "object", "additionalProperties": false,
			"description": "Active settings. A secret only reports presence. The browser stages changes locally.",
			"required":    []string{"name", "source", "apply", "editable", "pending"},
			"properties": obj{
				"name": str, "source": obj{"enum": []string{"default", "file", "process", "argument", "override"}},
				"apply":      obj{"enum": []string{"restart", "address", "live"}},
				"editable":   obj{"type": "boolean", "description": "Accepts a replacement or reset in this CRM. Other inputs require the installation operator."},
				"original":   obj{"description": "Source and value restored by reset. Secret settings report presence only."},
				"effective":  obj{"type": "integer", "minimum": 0, "description": "Running expression depth including accepted paths."},
				"oauthReady": obj{"type": "boolean", "description": "The installation has both a client ID and a secret for the provider."},
				"unit":       obj{"enum": []string{"minutes", "attempts", "MiB", "hops"}},
				"default":    str, "value": str, "pending": obj{"type": "null"}, "configured": obj{"type": "boolean"},
			},
			"oneOf": []obj{
				{"required": []string{"value", "default"}, "not": obj{"required": []string{"configured"}}, "properties": obj{"original": original("value", str)}},
				{"required": []string{"configured"}, "properties": obj{"value": false, "default": false, "original": original("configured", obj{"type": "boolean"})}},
			},
		},
		"TrashCount": object([]string{"object", "total"}, obj{
			"object": str, "total": obj{"type": "integer", "minimum": 1},
		}),
		"TrashSummary": object([]string{"items"}, obj{
			"items": obj{"type": "array", "items": ref("TrashCount")},
		}),
		"UpsertConflict": {
			"type": "object", "additionalProperties": false,
			"required": []string{"id", "createdAt", "values", "actorId", "reason"},
			"properties": obj{
				"actorId": ref("RecordId"), "reason": obj{"type": "string", "enum": []string{"multiple_matches", "contact_mismatch", "key_occupied"}},
				"id": ref("RecordId"), "createdAt": obj{"type": "string", "format": "date-time"},
				"values":     obj{"$ref": "#/components/schemas/RecordValues", "description": "Submitted values still visible to the administrator."},
				"resolvedAt": obj{"type": "string", "format": "date-time"}, "targetId": ref("RecordId"),
			},
		},
		"ConflictPage": {
			"type": "object", "additionalProperties": false,
			"required": []string{"items", "limit", "offset"},
			"properties": obj{
				"items":  obj{"type": "array", "maxItems": records.MaxRequestRecords, "items": ref("UpsertConflict")},
				"limit":  obj{"type": "integer", "minimum": 1, "maximum": records.MaxRequestRecords},
				"offset": obj{"type": "integer", "minimum": 0, "maximum": 2147483647},
			},
		},
		"ResolveConflict": {
			"type": "object", "additionalProperties": false,
			"required": []string{"target", "values"},
			"properties": obj{
				"target": ref("VersionedID"),
				"values": obj{"$ref": "#/components/schemas/RecordValues", "description": "Only these edits are applied. Send {} to retain the target unchanged. The original submission is retained for review."},
			},
		},
		"WebError": object([]string{"error"}, obj{
			"diagnostic": ref("DiagnosticEvent"),
			"issue":      ref("WorkflowIssue"),
			"current":    obj{"$ref": "#/components/schemas/Record", "description": "Optional current root for comparison after a stale card PATCH. Preserve the pending edit."},
			"error":      obj{"type": "string", "description": "A rejected record command with a required or invalid_when issue returns validation_failed. Keep the pending input and correct the indicated fields together."},
			"action":     str, "message": str, "issues": obj{"type": "array", "items": ref("FieldIssue")},
		}),
		"MetadataIssue": object([]string{"object", "code"}, obj{
			"object": str, "field": str, "path": str, "code": str, "params": obj{"type": "object"},
		}),
		"MetadataChangeError": object([]string{"error"}, obj{
			"diagnostic": ref("DiagnosticEvent"),
			"error":      str, "issues": obj{"type": "array", "items": ref("MetadataIssue")},
		}),
		"Login": object([]string{"login", "password"}, obj{"login": obj{"type": "string", "description": "Account login or email address."}, "password": obj{"type": "string", "writeOnly": true}, "rememberMe": rememberMe()}),
		"Publication": object([]string{"revision", "objects"}, obj{
			"revision": str, "objects": obj{"type": "object", "additionalProperties": obj{"type": "object"}},
			"catalogOptions": ref("CatalogOptionEdits"),
			"background":     obj{"type": "boolean", "description": "Queue a supported schema plan. Cannot be combined with retypes or catalogOptions."},
			"retypes":        obj{"type": "array", "minItems": 1, "uniqueItems": true, "items": ref("RetypeConfirmation")},
		}),
		"RetypeConfirmation": obj{"type": "object", "additionalProperties": false,
			"description": "Confirm an irreversible change of a stored calculation result at the submitted revision. The old column is archived. Review the old and new result types before confirming.",
			"required":    []string{"object", "field", "from", "to", "irreversible"},
			"properties":  obj{"object": str, "field": str, "from": str, "to": str, "irreversible": obj{"const": true}},
		},
		"RoleSection": obj{"type": "object", "additionalProperties": false, "required": []string{"read", "update"},
			"description": "Child sections inherit these permissions unless explicitly denied. Editing requires viewing.",
			"properties":  obj{"read": obj{"type": "boolean"}, "update": obj{"type": "boolean"}, "denyRead": stringsArray, "denyUpdate": stringsArray}},
		"RoleDefinition": object([]string{"revision", "definition"}, obj{"revision": str, "definition": object([]string{"objects", "admin", "files", "settings"}, obj{
			"settings": object([]string{"schema", "automation", "access", "integrations", "system"}, obj{
				"schema": ref("RoleSection"), "automation": ref("RoleSection"), "access": ref("RoleSection"),
				"integrations": ref("RoleSection"), "system": ref("RoleSection"),
			}),
			"deniedBookingResources": obj{"type": "array", "uniqueItems": true, "items": ref("RecordId")},
			"objects":                object([]string{"ownerField", "actions"}, obj{"ownerField": str, "actions": roleActions}),
			"admin":                  obj{"type": "object", "additionalProperties": obj{"type": "object", "additionalProperties": obj{"type": "boolean"}}},
			"files":                  obj{"type": "object", "additionalProperties": obj{"type": "object", "additionalProperties": obj{"type": "boolean"}}},
		})}),
		"RoleCopy": obj{"type": "object", "additionalProperties": false, "required": []string{"revision", "key", "name"},
			"properties": obj{"revision": str, "key": str, "name": str}},
		"RoleChange": obj{"allOf": []any{ref("RoleDefinition"), obj{
			"type": "object",
			"properties": obj{"policies": obj{
				"description": "Replace only this role's grants on the specified objects. Use [] to clear the role's grants on one object. The complete request is atomic.",
				"type":        "object", "additionalProperties": obj{"type": "array", "items": grant},
			}},
		}}},
		"RoleInspection": obj{"allOf": []any{ref("RoleDefinition"), obj{
			"type": "object", "description": "Only the selected role's grants are returned. Delegated readers cannot submit changes.",
			"required": []string{"roleId", "policies"},
			"properties": obj{"roleId": ref("RecordId"), "policies": obj{"type": "object", "additionalProperties": object([]string{"grants", "availableScopes"}, obj{
				"availableScopes": stringsArray, "grants": obj{"type": "array", "items": grant}, "ownerField": str, "groupField": str,
			})}},
		}}},
		"ObjectPolicy": object([]string{"revision", "grants"}, obj{"revision": str, "grants": obj{"type": "array", "items": grant}, "defaultRoleId": str, "ownerField": str, "groupField": str, "availableScopes": stringsArray}),
		"KeyGrant":     object([]string{"id", "userId", "token", "scopes"}, obj{"id": ref("RecordId"), "userId": ref("RecordId"), "token": obj{"type": "string", "description": "Returned only in this response."}, "scopes": stringsArray}),
		"KeyRequest":   object([]string{"name", "scopes"}, obj{"name": str, "scopes": stringsArray}),
		"KeyInfo": object([]string{"id", "userId", "name", "scopes", "createdAt"}, obj{
			"id": ref("RecordId"), "userId": ref("RecordId"), "name": str, "scopes": stringsArray,
			"createdAt": obj{"type": "string", "format": "date-time"}, "revokedAt": obj{"type": "string", "format": "date-time"},
		}),
		"KeyPage": object([]string{"items", "more"}, obj{
			"items": obj{"type": "array", "items": ref("KeyInfo"), "maxItems": 100}, "more": obj{"type": "boolean"},
		}),
		"IPReset": object([]string{"ip"}, obj{"ip": str}),
	}
}

func themeSchemas() map[string]obj {
	actions := func(names ...string) obj {
		return obj{"type": "array", "minItems": 1, "uniqueItems": true, "items": obj{"enum": names}}
	}
	delegated := obj{"type": "object", "additionalProperties": false, "properties": obj{
		"catalogs": actions("read", "update"), "localization": actions("read", "update"), "outgoing": actions("read", "update"),
		"users": actions("read"), "groups": actions("read"), "roles": actions("read"), "sharedFilters": actions("update"),
		"audit": actions("read"), "automations": actions("read", "create", "update"),
		"webhooks": actions("update"), "triggers": actions("update"),
		"jobs": actions("read", "create", "update"), "storage": actions("read", "update"),
		"metadata": actions("read", "update"), "apiKeys": actions("read", "create", "update"),
		"actions": actions("read", "create", "update"), "crm": actions("read"), "tasks": actions("read"),
	}}
	revision := obj{"type": "integer", "minimum": 0, "maximum": preferences.MaxRevision}
	values := obj{"type": "object", "maxProperties": preferences.MaxKeys, "propertyNames": obj{"type": "string", "maxLength": preferences.MaxKeyLength, "pattern": preferences.KeyPattern}, "additionalProperties": true, "description": "Flat map of atomic setting keys to opaque JSON values. An empty map clears this layer."}
	personal := obj{"type": "object", "additionalProperties": false, "required": []string{"revision", "values"}, "properties": obj{"revision": revision, "values": values}}
	return map[string]obj{
		"ThemeDefaults":     {"type": "object", "additionalProperties": false, "required": []string{"formatVersion", "revision", "values"}, "properties": obj{"revision": revision, "values": values, "formatVersion": obj{"type": "integer", "minimum": 1, "maximum": preferences.MaxRevision}}},
		"ThemeChange":       {"type": "object", "additionalProperties": false, "required": []string{"themeRevision", "revision", "values"}, "properties": obj{"revision": revision, "values": values, "themeRevision": revision}},
		"ThemeState":        {"type": "object", "additionalProperties": false, "required": []string{"theme", "personal", "canManage"}, "properties": obj{"messageOverrides": obj{"type": "object", "additionalProperties": obj{"type": "object", "additionalProperties": obj{"type": "string"}}}, "theme": ref("ThemeDefaults"), "personal": personal, "canManage": obj{"type": "boolean"}}},
		"WorkspaceDefaults": {"type": "object", "additionalProperties": false, "required": []string{"formatVersion", "revision", "values"}, "properties": obj{"revision": revision, "values": values, "formatVersion": obj{"type": "integer", "minimum": 1, "maximum": preferences.MaxRevision}}},
		"WorkspaceChange":   {"type": "object", "additionalProperties": false, "required": []string{"workspaceRevision", "revision", "values"}, "properties": obj{"revision": revision, "values": values, "workspaceRevision": revision}},
		"WorkspaceState":    {"type": "object", "additionalProperties": false, "required": []string{"workspace", "personal", "canManage"}, "properties": obj{"workspace": ref("WorkspaceDefaults"), "personal": personal, "canManage": obj{"type": "boolean"}, "adminActions": delegated, "aclRevision": obj{"type": "integer", "minimum": 1}}},
	}
}

func browserOperation(r endpoint) obj {
	success := obj{"description": "Success"}
	if r.path == "/admin/acl/{object}" && r.method == "GET" {
		success["content"] = jsonContent(ref("ObjectPolicy"))
	}
	if r.path == "/admin/acl/roles/{key}" && r.method == "GET" {
		success["content"] = jsonContent(ref("RoleInspection"))
	}
	if r.path == "/admin/acl/roles/{key}/copy" {
		success["content"] = jsonContent(obj{"type": "object", "required": []string{"id"}, "additionalProperties": false, "properties": obj{"id": ref("RecordId")}})
	}
	addJobOrStorageSuccess(r, success)
	if strings.HasPrefix(r.path, "/profile/avatar") && r.method == "GET" {
		success["content"] = jsonContent(obj{"type": "object", "required": []string{"value"}, "additionalProperties": false, "properties": obj{"value": obj{"oneOf": []any{ref("ProfileAvatar"), obj{"type": "null"}}}}})
	}
	addCollaborationSuccess(r, success)
	addPushSuccess(r, success)
	if r.path == "/profile" {
		success["content"] = jsonContent(ref("Profile"))
	}
	if r.path == "/admin/iam/invitations" {
		success["content"] = jsonContent(ref("IssuedInvitation"))
	}
	if r.path == "/documents/convert" {
		success["content"] = jsonContent(ref("DocumentConversion"))
	}
	responses := obj{r.status: success, "default": webError("default")}
	if r.path == "/admin/environment" {
		success["content"] = jsonContent(obj{"type": "array", "items": ref("InstallationVariable")})
		success["headers"] = obj{"ETag": obj{"required": true, "schema": obj{"type": "string"}}}
		if r.method == "GET" {
			headers := success["headers"].(obj)
			headers["X-Settings-Login-Origin"] = obj{"description": "Prepared origin awaiting administrator sign-in for this restart.", "schema": obj{"type": "string", "format": "uri"}}
			headers["X-Settings-Restart"] = obj{"description": "Revision of the last restart attempt.", "schema": obj{"type": "string"}}
			headers["X-Settings-Failure"] = obj{"description": "Safe failure code when the previous version was restored.", "schema": obj{"type": "string"}}
		}
		if r.method == "PUT" {
			responses["202"] = obj{"description": "Restart in progress. Read the outcome with GET. If loginOrigin is present, the administrator must sign in there.", "content": jsonContent(obj{
				"type": "object", "required": []string{"revision"}, "properties": obj{
					"revision": obj{"type": "string"}, "loginOrigin": obj{"type": "string", "format": "uri"},
				},
			})}
			for _, code := range []string{"400", "409", "413", "415"} {
				responses[code] = webError(code)
			}
		}
		for _, code := range []string{"401", "403", "503"} {
			responses[code] = webError(code)
		}
	}
	addCredentialResponses(r, success, responses)
	addRegistrationResponses(r, success, responses)
	if r.method == "POST" && (r.path == "/admin/api-keys" || r.path == "/admin/api-keys/{id}/rotate") {
		success["content"] = jsonContent(ref("KeyGrant"))
	}
	if (r.path == "/profile" || r.path == "/admin/iam/invitations") && r.method != "GET" {
		for _, code := range []string{"400", "401", "403", "409", "413", "415", "503"} {
			responses[code] = webError(code)
		}
	}
	if r.path == "/admin/storage/connections/{id}/status" {
		for _, code := range []string{"400", "401", "403", "404", "503"} {
			responses[code] = webError(code)
		}
	}
	if r.path == "/admin/storage/folders/list" || r.path == "/admin/storage/folders/create" {
		for _, code := range []string{"400", "401", "403", "404", "413", "415", "503"} {
			responses[code] = webError(code)
		}
		if r.path == "/admin/storage/folders/create" {
			responses["409"] = webError("409")
		}
	}

	if (r.path == "/admin/acl/{object}" || r.path == "/admin/metadata" || r.path == "/admin/metadata/catalogs" || strings.HasPrefix(r.path, "/admin/acl/roles/")) && r.method != "GET" {
		responses["409"] = webError("409")
	}
	if r.path == "/admin/metadata" && r.method == http.MethodPost {
		responses["202"] = obj{"description": "Schema change queued. Existing revision remains active until completion. Poll Location.", "content": jsonContent(ref("OwnedJobRun"))}
		responses["400"] = obj{"description": http.StatusText(http.StatusBadRequest), "content": jsonContent(ref("MetadataChangeError"))}
	}
	op := obj{"summary": r.summary, "responses": responses}
	var params []any
	for _, part := range strings.Split(r.path, "/") {
		if strings.HasPrefix(part, "{") {
			params = append(params, obj{"name": part[1 : len(part)-1], "in": "path", "required": true, "schema": obj{"type": "string"}})
		}
	}
	parameter := func(name, location, kind, desc string) obj {
		return obj{"name": name, "in": location, "description": desc, "schema": obj{"type": kind}}
	}
	switch r.path {
	case "/admin/storage/oauth/google_drive/callback", "/admin/storage/oauth/yandex_disk/callback":
		success["headers"] = obj{"Location": obj{"required": true, "schema": obj{"type": "string", "format": "uri-reference"}}}
		params = append(params, obj{"name": "state", "in": "query", "required": true, "schema": obj{"type": "string"}},
			parameter("code", "query", "string", "Single-use authorization code."), parameter("error", "query", "string", "Sign-in declined or interrupted."))
	case "/admin/storage/oauth", "/admin/storage/oauth/start", "/admin/storage/oauth/resume", "/admin/storage/oauth/save", "/admin/storage/oauth/cancel":
		for _, code := range []string{"400", "401", "403", "503"} {
			responses[code] = webError(code)
		}
		if r.method == "POST" {
			for _, code := range []string{"413", "415"} {
				responses[code] = webError(code)
			}
		}
		if r.path == "/admin/storage/oauth/save" {
			responses["404"] = webError("404")
			responses["409"] = webError("409")
		}
	case "/trash":
		success["content"] = jsonContent(ref("TrashSummary"))
		for _, code := range []string{"400", "401", "403", "503"} {
			responses[code] = webError(code)
		}
	case "/admin/api-keys":
		if r.method == http.MethodGet {
			success["content"] = jsonContent(ref("KeyPage"))
			params = append(params,
				obj{"name": "search", "in": "query", "schema": obj{"type": "string", "minLength": 1, "maxLength": 160}},
				obj{"name": "limit", "in": "query", "schema": obj{"type": "integer", "minimum": 1, "maximum": 100, "default": 50}},
				obj{"name": "offset", "in": "query", "schema": obj{"type": "integer", "minimum": 0, "maximum": 1000000, "default": 0}},
			)
			for _, code := range []string{"400", "401", "403", "503"} {
				responses[code] = webError(code)
			}
		}
	case "/options":
		success["content"] = jsonContent(ref("CreatedOption"))
		op["description"] = "Find or append a choice through an editable field with allowCustomOptions. The server resolves the catalog and private draft. Store the returned key with the record in a separate save."
		for _, code := range []string{"400", "401", "403", "404", "409", "413", "415", "503"} {
			responses[code] = webError(code)
		}
	case "/tags":
		success["content"] = jsonContent(ref("TagCatalog"))
		for _, code := range []string{"400", "401", "403", "503"} {
			responses[code] = webError(code)
		}
		if r.method != "GET" {
			for _, code := range []string{"409", "413", "415"} {
				responses[code] = webError(code)
			}
		}
		if r.method == "POST" {
			op["description"] = "Send up to 16 KiB. Supply draftRevision for a private draft. The response key identifies the active option. Save it separately in the record's tagField array."
			success["content"] = jsonContent(ref("CreatedTag"))
			responses["404"] = webError("404")
		} else if r.method == "PUT" {
			op["description"] = "Send the complete catalog at its observed version, up to 1 MiB. Omit a tag to remove its definition. Stored keys remain on records."
		}
	case "/workspace", "/admin/workspace", "/workspace/preferences":
		success["content"] = jsonContent(ref("WorkspaceState"))
	case "/theme", "/admin/theme", "/theme/preferences":
		success["content"] = jsonContent(ref("ThemeState"))
		for _, code := range []string{"400", "401", "403", "503"} {
			responses[code] = webError(code)
		}
		if r.method == "PUT" {
			op["description"] = "Send the whole layer, up to 1 MiB. On theme_conflict reload both layers before retrying."
			for _, code := range []string{"409", "413", "415"} {
				responses[code] = webError(code)
			}
		}
	case attachmentTreePath:
		params = []any{obj{"$ref": "#/components/parameters/ObjectKey"}, obj{"$ref": "#/components/parameters/RecordID"}}
		success["content"] = jsonContent(ref("AttachmentTreePage"))
		for _, code := range []string{"400", "401", "403", "404", "413", "415", "503"} {
			responses[code] = webError(code)
		}
	case "/records/{object}/conflicts", "/records/{object}/conflicts/{id}/resolve":
		params = []any{obj{"$ref": "#/components/parameters/ObjectKey"}}
		for _, code := range []string{"400", "401", "403", "404", "503"} {
			responses[code] = webError(code)
		}
		if r.method == http.MethodGet {
			params = append(params,
				obj{"name": "state", "in": "query", "schema": obj{"type": "string", "enum": []string{"open", "resolved"}, "default": "open"}},
				obj{"$ref": "#/components/parameters/Limit"}, obj{"$ref": "#/components/parameters/Offset"})
			success["content"] = jsonContent(ref("ConflictPage"))
		} else {
			params = append(params, obj{"$ref": "#/components/parameters/RecordID"})
			for _, code := range []string{"409", "413", "415"} {
				responses[code] = webError(code)
			}
			success["content"] = jsonContent(ref("Record"))
		}
	case "/jobs/imports":
		params = append(params, parameter("object", "query", "string", "Required for NDJSON input. Omit for JSON."), obj{"name": "batchSize", "in": "query", "schema": recordBatchSize(), "description": "Optional NDJSON batch size. Omit for JSON."})
		fallthrough
	case "/jobs/exports", "/jobs/exports/file":
		params = append(params, parameter("Idempotency-Key", "header", "string", "Optional key for submission retries."))
	case "/jobs/imports/apply":
		key := parameter("Idempotency-Key", "header", "string", "Stable key for this create-only import.")
		key["required"] = true
		params = append(params, key)
	case "/jobs/{id}/result":
		params = append(params, parameter("after", "query", "integer", "Page cursor. Defaults to zero."))
	case "/jobs", "/admin/jobs/runs":
		names := []string{"group", "state"}
		if r.path == "/jobs" {
			names = []string{"scheduleId"}
		}
		for _, q := range names {
			params = append(params, parameter(q, "query", "string", "Optional run filter."))
		}
		for _, q := range []string{"limit", "offset"} {
			params = append(params, parameter(q, "query", "integer", "Optional pagination setting."))
		}
	}
	switch r.path {
	case "/jobs/imports/preview", "/jobs/imports/apply", "/jobs/exports/file", "/jobs/{id}/file":
		for _, code := range []string{"400", "401", "403", "404", "408", "409", "413", "503"} {
			responses[code] = webError(code)
		}
		if r.method == "POST" {
			responses["415"] = webError("415")
		}
	}
	params = webhookParameters(r, params, success, responses)
	params = addCollaborationParameters(r, params)
	params = transferParameters(r, params, success, responses)
	params = editorParameters(r, params, success, responses)
	params = presentationParameters(r, params, success, responses)
	params = planningParameters(r, params, success, responses)
	params = taskParameters(r, params, success, responses)
	params = workflowParameters(r, params, success, responses)
	params = liveParameters(r, params, success, op)
	if len(params) > 0 {
		op["parameters"] = params
	}
	if r.body != "" {
		content := jsonContent(ref(r.body))
		if r.body == "LegacyArchive" {
			content = obj{"application/zip": obj{"schema": ref(r.body)}}
		}
		if r.body == "SheetPreviewForm" || r.body == "SheetApplyForm" {
			content = obj{"multipart/form-data": obj{"schema": ref(r.body)}}
		}
		if r.path == "/jobs/imports" {
			content["application/x-ndjson"] = obj{"schema": obj{"type": "string", "description": "One JSON object per line. Supply object and optional batchSize query parameters for streaming import."}}
		}
		op["requestBody"] = obj{"required": r.path != "/iam/session/rotate", "content": content}
	}
	secure(op, strings.ToLower(r.method), r.path)
	return op
}
