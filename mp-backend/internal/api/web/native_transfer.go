package web

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"mime"
	"net/http"
	"slices"
	"strconv"
	"strings"

	"golang.org/x/text/encoding"
	"golang.org/x/text/transform"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
	"mpcrm/internal/iam"
	"mpcrm/internal/utils/jsonutil"
)

func (rt *Router) nativeTransfer(w http.ResponseWriter, r *http.Request, p iam.Principal) {
	ctx, cancel := importContext(w, r)
	defer cancel()
	publisher, store, ok := rt.transferServices(w, ctx, p)
	if !ok {
		return
	}
	repo, ok := store.(transfer.NativeRepository)
	if !ok {
		reject(w, 503, "metadata_unavailable")
		return
	}
	if r.URL.RawQuery != "" || len(r.Header.Values("Idempotency-Key")) != 0 {
		reject(w, 400, "invalid_import")
		return
	}
	export := strings.HasSuffix(r.URL.Path, "/export")
	limit := int64(maxMetadataChangeBytes)
	if !export {
		limit += transfer.SystemMaxBytes
	}
	if r.ContentLength > limit {
		reject(w, 413, "request_too_large")
		return
	}
	body, size, err := readTransferBody(w, r, limit)
	if err != nil {
		var large *http.MaxBytesError
		if errors.As(err, &large) {
			reject(w, 413, "request_too_large")
		} else {
			reject(w, 400, "invalid_import")
		}
		return
	}
	if body == nil {
		return
	}
	pack, _ := body["package"].(map[string]any)
	full := export && body["mode"] == "full" || !export && pack["format"] == transfer.SystemFormat
	if !export && (size > transfer.SystemMaxBytes || !full && size > transfer.NativeMaxBytes) {
		reject(w, 413, "request_too_large")
		return
	}
	if full {
		systemTransfer(w, r, ctx, p, publisher, store, body, export)
		return
	}
	if export {
		// The editor needs one complete source document. Never treat
		// record exports or a multi-object package as an editor read.
		source, editor := body["sourceOnly"]
		delete(body, "sourceOnly")
		req, ok := exportSelection(body)
		if !ok || editor && (source != true || len(req.Objects) != 1 || req.Records != nil || req.Mode != "" || req.Roles != nil || req.IncludeResources || req.IncludeMessages) {
			reject(w, 400, "invalid_import")
			return
		}
		runTransfer(w, ctx, store, p, "export", !editor, func(ctx context.Context) (any, error) {
			return transfer.Export(ctx, p, req, publisher, repo)
		})
		return
	}
	in, err := importSelection(body, strings.HasSuffix(r.URL.Path, "/apply"))
	if err != nil {
		transferReply(w, "import", nil, err)
		return
	}
	runTransfer(w, ctx, store, p, "import", in.Digest != "", func(ctx context.Context) (any, error) {
		return in.Process(ctx, p, publisher, repo)
	})
}

// An explicit empty list selects none of this kind. Preserve the difference
// from an omitted selector, which can select the complete package.
func transferList(value any, valid func(string) bool) ([]string, bool) {
	list, ok := value.([]any)
	if !ok || len(list) > records.MaxRequestRecords {
		return nil, false
	}
	items := make([]string, len(list))
	for i, entry := range list {
		items[i], _ = entry.(string)
		if !valid(items[i]) {
			return nil, false
		}
	}
	return items, true
}

func exportSelection(body map[string]any) (out transfer.ExportRequest, ok bool) {
	for key, value := range body {
		switch key {
		case "mode":
			if value != "selective" {
				return out, false
			}
			out.Mode = "selective"
		case "roles":
			if out.Roles, ok = transferList(value, records.ValidID); !ok {
				return out, false
			}
		case "includeMessages":
			if out.IncludeMessages, ok = value.(bool); !ok {
				return out, false
			}
		case "includeResources":
			if out.IncludeResources, ok = value.(bool); !ok {
				return out, false
			}
		case "objects":
			if out.Objects, ok = transferList(value, metadata.ValidObjectKey); !ok {
				return out, false
			}
		case "records":
			byObject, ok := value.(map[string]any)
			if !ok || len(byObject) > records.MaxRequestRecords {
				return out, false
			}
			out.Records = map[string][]string{}
			for object, ids := range byObject {
				if out.Records[object], ok = transferList(ids, records.ValidID); !ok || !metadata.ValidObjectKey(object) {
					return out, false
				}
			}
		default:
			return out, false
		}
	}
	return out, true
}

func importSelection(body map[string]any, apply bool) (in transfer.NativeImport, err error) {
	in.Package, err = nativePackage(body["package"])
	if err != nil {
		return in, err
	}
	for _, key := range slices.Sorted(maps.Keys(body)) {
		value := body[key]
		var ok bool
		switch key {
		case "package":
			continue
		case "digest":
			in.Digest, _ = value.(string)
			// Process commits on a nonempty digest. A preview must never
			// dispatch an application, even if a caller resends a prior body.
			if !apply || !validMetadataRevision(in.Digest) {
				return in, records.ErrInvalid
			}
		case "objects":
			if in.Objects, ok = transferList(value, metadata.ValidObjectKey); !ok {
				return in, &records.FieldError{Path: "/" + key, Code: "incompatible_mapping"}
			}
		case "keepExisting":
			if in.KeepExisting, ok = transferList(value, metadata.ValidObjectKey); !ok {
				return in, &records.FieldError{Path: "/" + key, Code: "incompatible_mapping"}
			}
		case "records":
			if in.Records, ok = transferList(value, records.ValidID); !ok {
				return in, &records.FieldError{Path: "/" + key, Code: "incompatible_mapping"}
			}
		case "roles":
			if !strictSelection(value, &in.Roles) {
				return in, records.ErrInvalid
			}
		case "includeMessages":
			flag, ok := value.(bool)
			if !ok {
				return in, records.ErrInvalid
			}
			in.IncludeMessages = &flag
		case "choices":
			in.Choices, err = importChoices(value)
			if err != nil {
				return in, err
			}
		case "replacements", "decisions":
			entries, ok := value.(map[string]any)
			if !ok {
				return in, &records.FieldError{Path: "/" + key, Code: "incompatible_mapping"}
			}
			mapping := make(map[string]string, len(entries))
			for id, entry := range entries {
				target, _ := entry.(string)
				if !records.ValidID(id) || !(records.ValidID(target) || key == "decisions" && target == "create") {
					return in, &records.FieldError{Path: "/" + key, Code: "incompatible_mapping"}
				}
				mapping[id] = target
			}
			if key == "decisions" {
				in.Decisions = mapping
			} else {
				in.Replacements = mapping
			}
		default:
			return in, unknownProperty("", key)
		}
	}
	if apply != (in.Digest != "") {
		return in, records.ErrInvalid
	}
	return in, nil
}

// Report a bounded, addressable property, never the rejected value or a
// free-form property name supplied by the uploaded file.
func unknownProperty(path, key string) error {
	if metadata.ValidResourceKey(key) {
		path += "/" + key
	}
	return &records.FieldError{Path: path, Code: "unknown_property"}
}

func packageCatalog(path string, entry any) (json.RawMessage, error) {
	catalog, ok := entry.(map[string]any)
	if !ok {
		return nil, &records.FieldError{Path: path, Code: "invalid_package_value"}
	}
	name, _ := catalog["name"].(string)
	if !metadata.ValidCatalogName(name) {
		return nil, &records.FieldError{Path: path + "/name", Code: "invalid_catalog_name"}
	}
	if _, ok := catalog["options"].([]any); !ok {
		return nil, &records.FieldError{Path: path + "/options", Code: "invalid_catalog_options"}
	}
	for _, property := range slices.Sorted(maps.Keys(catalog)) {
		switch property {
		case "name", "options":
		case "key":
			key, _ := catalog[property].(string)
			if !metadata.ValidCatalogKey(key) {
				return nil, &records.FieldError{Path: path + "/key", Code: "invalid_catalog_key"}
			}
		case "names":
			names, ok := catalog[property].(map[string]any)
			if !ok {
				return nil, &records.FieldError{Path: path + "/names", Code: "invalid_catalog_names"}
			}
			for lang, value := range names {
				label, _ := value.(string)
				if !metadata.ValidCatalogTranslation(lang, label) {
					return nil, &records.FieldError{Path: path + "/names", Code: "invalid_catalog_names"}
				}
			}
		default:
			return nil, unknownProperty(path, property)
		}
	}
	return json.Marshal(catalog)
}

func nativePackage(value any) (pack transfer.Package, err error) {
	doc, _ := value.(map[string]any)
	for _, key := range slices.Sorted(maps.Keys(doc)) {
		switch key {
		case "roles":
			if !strictSelection(doc[key], &pack.Roles) {
				return pack, records.ErrInvalid
			}
		case "settings":
			if !strictMap(doc[key], &pack.Settings) {
				return pack, records.ErrInvalid
			}
		case "messages":
			if !strictMap(doc[key], &pack.Messages) {
				return pack, records.ErrInvalid
			}
		case "format", "version", "objects", "records", "catalogs":
		default:
			return pack, unknownProperty("", key)
		}
	}
	objects, haveObjects := doc["objects"].(map[string]any)
	rows, haveRows := doc["records"].([]any)
	pack.Format, _ = doc["format"].(string)
	version, _ := doc["version"].(json.Number)
	if version != "1" {
		return pack, &records.FieldError{Path: "/version", Code: "invalid_package_value"}
	}
	if !haveObjects || len(objects) > records.MaxRequestRecords {
		return pack, &records.FieldError{Path: "/objects", Code: "invalid_package_value"}
	}
	if !haveRows || len(rows) > records.MaxRequestRecords {
		return pack, &records.FieldError{Path: "/records", Code: "invalid_package_value"}
	}
	if raw, exists := doc["catalogs"]; exists {
		catalogs, ok := raw.(map[string]any)
		if !ok {
			return pack, &records.FieldError{Path: "/catalogs", Code: "invalid_package_value"}
		}
		pack.Catalogs = make(map[string]json.RawMessage, len(catalogs))
		for _, id := range slices.Sorted(maps.Keys(catalogs)) {
			if !metadata.ValidCatalogID(id) {
				return pack, &records.FieldError{Path: "/catalogs", Code: "invalid_package_value"}
			}
			pack.Catalogs[id], err = packageCatalog("/catalogs/"+id, catalogs[id])
			if err != nil {
				return pack, err
			}
		}
	}
	pack.Version = 1
	pack.Objects = make(map[string]json.RawMessage, len(objects))
	for name, obj := range objects {
		if _, ok := obj.(map[string]any); !ok || !metadata.ValidObjectKey(name) {
			return pack, &records.FieldError{Path: "/objects", Code: "invalid_package_value"}
		}
		raw, err := json.Marshal(obj)
		if err != nil {
			return pack, err
		}
		pack.Objects[name] = raw
	}
	pack.Records = make([]records.Node, len(rows))
	for i, entry := range rows {
		row, _ := entry.(map[string]any)
		node := &pack.Records[i]
		node.Object, _ = row["object"].(string)
		node.ID, _ = row["id"].(string)
		node.Values, _ = row["values"].(map[string]any)
		if len(row) != 3 || node.Values == nil || node.ID == "" || node.Object == "" {
			return pack, &records.FieldError{Path: "/records/" + strconv.Itoa(i), Code: "invalid_package_value"}
		}
	}
	return pack, nil
}

func importChoices(value any) (transfer.Choices, error) {
	items, ok := value.(map[string]any)
	if !ok {
		return nil, records.ErrInvalid
	}
	out := transfer.Choices{}
	for path, raw := range items {
		if !strings.HasPrefix(path, "/") || len(path) > 2048 || (raw != "keep" && raw != "replace") {
			return nil, records.ErrInvalid
		}
		out[path] = raw.(string)
	}
	return out, nil
}

func strictSelection[T any](value any, dst *map[string]T) bool {
	entries, ok := value.(map[string]any)
	if !ok || len(entries) > records.MaxRequestRecords {
		return false
	}
	for id, entry := range entries {
		doc, ok := entry.(map[string]any)
		if !ok || !records.ValidID(id) || !validRoleScope(doc) {
			return false
		}
	}
	return strictMap(value, dst)
}

func strictMap[T any](value any, dst *map[string]T) bool {
	if _, ok := value.(map[string]any); !ok {
		return false
	}
	raw, err := json.Marshal(value)
	if err != nil {
		return false
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	return d.Decode(dst) == nil
}

// Read the envelope one member at a time. Decoding the entire import into
// a RawMessage would duplicate the encrypted archive before decoding it.
func readTransferBody(w http.ResponseWriter, r *http.Request, limit int64) (map[string]any, int64, error) {
	typ, _, err := mime.ParseMediaType(single(r.Header, "Content-Type"))
	if err != nil || typ != "application/json" {
		reject(w, 415, "unsupported_media_type")
		return nil, 0, nil
	}
	bodyReader := http.MaxBytesReader(w, r.Body, limit)
	dec := json.NewDecoder(transform.NewReader(bodyReader, encoding.UTF8Validator))
	dec.UseNumber()
	token, err := dec.Token()
	if err != nil {
		return nil, 0, err
	}
	if token != json.Delim('{') {
		return nil, 0, records.ErrInvalid
	}
	var size int64
	body := map[string]any{}
	for dec.More() {
		key, err := dec.Token()
		if err != nil {
			return nil, 0, err
		}
		name, ok := key.(string)
		if _, duplicate := body[name]; !ok || duplicate {
			return nil, 0, records.ErrInvalid
		}
		start := dec.InputOffset()
		value, err := jsonutil.ReadValue(dec, jsonutil.MaxDepth+3)
		if err != nil {
			return nil, 0, err
		}
		if name == "package" {
			size = dec.InputOffset() - start - 1
		}
		body[name] = value
	}
	if _, err := dec.Token(); err != nil {
		return nil, 0, err
	}
	if dec.InputOffset()-size > maxMetadataChangeBytes {
		return nil, 0, &http.MaxBytesError{Limit: maxMetadataChangeBytes}
	}
	if _, err := dec.Token(); err != io.EOF {
		if err == nil {
			err = records.ErrInvalid
		}
		return nil, 0, err
	}
	return body, size, nil
}

// In an ACL, omitting the field list means all fields. Reject invalid lists
// and aliases before encoding/json can turn null into an absent restriction.
func validRoleScope(value any) bool {
	switch item := value.(type) {
	case nil:
		return false
	case map[string]any:
		for key, child := range item {
			if key == "" || key[0] >= 'A' && key[0] <= 'Z' || !validRoleScope(child) {
				return false
			}
		}
	case []any:
		for _, child := range item {
			if !validRoleScope(child) {
				return false
			}
		}
	}
	return true
}
