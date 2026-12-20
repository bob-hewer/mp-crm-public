package v1

import (
	_ "embed"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"slices"
	"strings"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/storage"
	"mpcrm/internal/iam"
)

//go:embed openapi.json
var platformSpec []byte

type apiMap = map[string]any

func serveOpenAPI(repo *recordhttp.Handler) func(http.ResponseWriter, *http.Request, iam.Principal) {
	return func(w http.ResponseWriter, r *http.Request, p iam.Principal) {
		w.Header().Add("Vary", "Authorization")
		var source integrations.CatalogRepository
		if repo != nil {
			source, _ = repo.Repository.(integrations.CatalogRepository)
		}
		unavailable := func() {
			writeError(w, 503, "RECORDS_UNAVAILABLE", "The integration API description is unavailable.")
		}
		if source == nil {
			unavailable()
			return
		}
		catalog, err := source.IntegrationCatalog(r.Context(), p)
		switch {
		case errors.Is(err, iam.ErrInvalidCredential):
			unauthorized(w)
		case errors.Is(err, records.ErrForbidden):
			writeError(w, 403, "RECORD_FORBIDDEN", "API discovery requires record read access or a permitted file transfer.")
		case err != nil:
			unavailable()
		default:
			spec, err := projectOpenAPI(catalog)
			if err != nil {
				unavailable()
				return
			}
			writeJSON(w, 200, spec)
		}
	}
}

// Decode a fresh document for each principal. The only shared input is the
// embedded platform contract. Never cache a projection by catalog revision.
func projectOpenAPI(c integrations.Catalog) (apiMap, error) {
	var doc apiMap
	if err := json.Unmarshal(platformSpec, &doc); err != nil {
		return nil, err
	}
	// Static examples describe a fictitious installation, not the current
	// field names or available objects. Remove them before adding any user keys.
	walkAPI(doc, func(v apiMap) { delete(v, "example"); delete(v, "examples") })
	components := doc["components"].(apiMap)
	paths := apiMap{}
	schemas := components["schemas"].(apiMap)
	for _, obj := range c.Objects {
		addRecordSchemas(schemas, obj)
	}
	if len(c.Storage) > 0 {
		scopes := slices.Concat(c.Storage["read"], c.Storage["write"])
		slices.Sort(scopes)
		schemas["StoragePurpose"].(apiMap)["enum"] = slices.Compact(scopes)
	}
	if c.RecordRead {
		doc["x-mpcrm-revision"] = c.Revision
	}
	for path, group := range doc["paths"].(apiMap) {
		for method, value := range group.(apiMap) {
			op := value.(apiMap)
			switch {
			case strings.HasPrefix(path, "/api/v1/records/{object}"):
				for _, obj := range c.Objects {
					if !recordOperation(op["operationId"].(string), obj, c.RecordWrite) {
						continue
					}
					projected := specializeOperation(op, "object", obj.Object)
					bindRecordOperation(projected, obj, components)
					addOperation(paths, strings.Replace(path, "{object}", obj.Object, 1), method, projected)
				}
			case strings.HasPrefix(path, "/api/v1/actions/{key}"):
				for _, action := range c.Actions {
					projected := specializeOperation(op, "key", action.Key)
					projected["x-mpcrm-action"] = action
					bindActionInput(projected, action)
					addOperation(paths, strings.Replace(path, "{key}", action.Key, 1), method, projected)
				}
			case path == "/api/v1/webhooks/{key}":
				for _, key := range c.Hooks {
					addOperation(paths, strings.Replace(path, "{key}", key, 1), method, specializeOperation(op, "key", key))
				}
			case strings.Contains(path, "/storage/{purpose}"):
				capability := "read"
				if method == "post" {
					capability = "write"
				}
				for _, purpose := range c.Storage[capability] {
					addOperation(paths, strings.Replace(path, "{purpose}", purpose, 1), method, specializeOperation(op, "purpose", purpose))
				}
			case platformOperation(path, method, c):
				addOperation(paths, path, method, op)
			}
		}
	}
	doc["paths"] = paths
	if paths["/api/v1/tags"] != nil {
		bindTagSchemas(schemas)
	} else if group, ok := paths["/api/v1/search"].(apiMap); ok {
		search := group["post"].(apiMap)
		search["summary"] = "Search accessible record titles across objects"
		search["description"] = "Requires records:read. Skips objects marked serviceOnly in the record catalog."
		search["requestBody"] = bindJSON(search["requestBody"].(apiMap), schemaRef("RecordSearch"))
		delete(schemas["SearchPage"].(apiMap)["properties"].(apiMap), "nextCursor")
	}
	if err := retainComponents(paths, components); err != nil {
		return nil, err
	}
	return doc, nil
}

func platformOperation(path, method string, c integrations.Catalog) bool {
	switch path {
	case "/api/v1", "/api/v1/openapi.json":
		return true
	case "/api/v1/records", "/api/v1/search", "/api/v1/expressions/functions", "/api/v1/actions", "/api/v1/workflow-runs/{id}":
		return c.RecordRead
	case "/api/v1/tags":
		return c.RecordRead && slices.ContainsFunc(c.Objects, func(object integrations.Object) bool {
			return object.Fields["tags"].Type == "multi_enum"
		})
	case "/api/v1/workflow-runs/{id}/cancel", "/api/v1/workflow-runs/{id}/retry":
		return c.RecordRead && c.RecordWrite
	case "/api/v1/attachments", "/api/v1/attachments/{id}", "/api/v1/attachments/{id}/info", "/api/v1/attachments/{id}/crop":
		read := slices.Contains(c.Storage["read"], storage.Files)
		write := slices.Contains(c.Storage["write"], storage.Files)
		if method == "delete" {
			return write
		}
		if method == "get" {
			return read && c.RecordRead
		}
		if !read || !write {
			return false
		}
		for _, obj := range c.Objects {
			if !obj.Attach {
				continue
			}
			for _, f := range obj.Fields {
				if (f.Create || f.Update) && (f.Type == "image" || f.Type == "attachments" && path == "/api/v1/attachments") {
					return true
				}
			}
		}
	}
	return false
}

// A new platform operation needs an explicit visibility decision. In
// particular, read operations may use POST and mutations may use DELETE.
func recordOperation(id string, o integrations.Object, write bool) bool {
	has := func(a string) bool { return slices.Contains(o.Actions, a) }
	switch id {
	case "listRecords", "getRecord", "getRecordSchema", "queryRecords", "recordCapabilities", "selectRecords", "listRecordViews", "getRecordBatch":
		return true
	case "findRecordDuplicates":
		return o.Match
	case "listRecordComments":
		return o.ReadFeed
	case "postRecordComment", "editRecordComment", "deleteRecordComment":
		return write && o.ReadFeed && o.Comment
	case "getRecordPipeline":
		return o.Pipeline != ""
	case "getTrash", "listTrash":
		return o.Object != "User"
	case "getRecordRelation", "setRecordRelation", "clearRecordRelation", "linkRecord", "unlinkRecord":
		fields, _ := relationChoices(o, id)
		return len(fields) > 0
	case "createRecord":
		return has("create")
	case "updateRecord":
		return has("update")
	case "deleteRecord":
		return has("delete")
	case "archiveRecord":
		return has("archive")
	case "restoreRecord":
		return has("restore")
	case "emptyRecordTrash", "purgeRecord":
		return has("purge")
	case "mergeRecords":
		return o.Object != "User" && o.Object != "Role" && o.Object != "Group" && has("update") && has("delete")
	case "upsertRecord":
		return len(o.UniqueKeys) > 0 && (has("create") || has("update"))
	case "previewRecordLifecycle":
		return has("archive") || has("delete") || has("restore")
	case "applyRecordBatch":
		return has("update") || has("delete") || has("restore") || has("archive") || has("purge")
	case "createRecordView", "replaceRecordView", "deleteRecordView", "setViewPreferences":
		return write
	case "previewRecordTransition", "transitionRecord":
		return len(o.Transitions) > 0
	}
	return false
}

func addOperation(paths apiMap, path, method string, op apiMap) {
	if paths[path] == nil {
		paths[path] = apiMap{}
	}
	paths[path].(apiMap)[method] = op
}

// One path per object, process or purpose keeps request and response types
// precise for ordinary OpenAPI clients. All other parameters remain shared.
func specializeOperation(op apiMap, name, value string) apiMap {
	result := maps.Clone(op)
	result["operationId"] = op["operationId"].(string) + "_" + value
	var params []any
	src, _ := op["parameters"].([]any)
	for _, v := range src {
		p := v.(apiMap)
		if p["name"] == name || p["$ref"] == "#/components/parameters/ObjectKey" || p["$ref"] == "#/components/parameters/StoragePurpose" || p["$ref"] == "#/components/parameters/WorkflowKey" {
			continue
		}
		params = append(params, p)
	}
	if len(params) == 0 {
		delete(result, "parameters")
	} else {
		result["parameters"] = params
	}
	return result
}

func walkAPI(value any, visit func(apiMap)) {
	switch v := value.(type) {
	case apiMap:
		visit(v)
		for _, item := range v {
			walkAPI(item, visit)
		}
	case []any:
		for _, item := range v {
			walkAPI(item, visit)
		}
	}
}

// Drop unreferenced request and response schemas as well as their paths.
// Follow references transitively, recording each before expanding cycles.
func retainComponents(paths, components apiMap) error {
	keep := map[string]bool{}
	var err error
	var follow func(apiMap)
	follow = func(item apiMap) {
		ref, ok := item["$ref"].(string)
		if !ok || keep[ref] {
			return
		}
		p := strings.Split(ref, "/")
		if len(p) != 4 || p[0] != "#" || p[1] != "components" {
			err = errors.New("invalid OpenAPI component reference")
			return
		}
		entries, _ := components[p[2]].(apiMap)
		if entries[p[3]] == nil {
			err = errors.New("missing OpenAPI component")
			return
		}
		keep[ref] = true
		walkAPI(entries[p[3]], follow)
	}
	walkAPI(paths, follow)
	for kind, group := range components {
		if kind == "securitySchemes" {
			continue
		}
		for name := range group.(apiMap) {
			if !keep["#/components/"+kind+"/"+name] {
				delete(group.(apiMap), name)
			}
		}
	}
	return err
}
