package recordhttp

import (
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/jsonutil"
)

var errTooLarge = errors.New("record request too large")
var errMedia = errors.New("unsupported media type")

func readChange(w http.ResponseWriter, r *http.Request, create bool) (records.Change, error) {
	var cmd records.Change
	types := r.Header.Values("Content-Type")
	if len(types) != 1 {
		return cmd, errMedia
	}
	mt, _, e := mime.ParseMediaType(types[0])
	if e != nil || mt != "application/json" {
		return cmd, errMedia
	}
	b, e := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<20))
	if e != nil {
		var large *http.MaxBytesError
		if errors.As(e, &large) {
			return cmd, errTooLarge
		}
		return cmd, records.ErrInvalid
	}
	m, e := jsonutil.ParseObject(b)
	if e != nil {
		return cmd, records.ErrInvalid
	}
	for k := range m {
		if !(k == "values" || k == "related" || create && k == "id" || !create && k == "version") {
			return cmd, records.ErrInvalid
		}
	}
	var ok bool
	cmd.Values, ok = m["values"].(map[string]any)
	if !ok {
		return cmd, records.ErrInvalid
	}
	if id, exists := m["id"]; exists {
		cmd.ID, ok = id.(string)
		if !ok || !records.ValidID(cmd.ID) {
			return cmd, records.ErrInvalid
		}
	}
	if !create {
		ver, ok := m["version"].(json.Number)
		if !ok {
			return cmd, records.ErrInvalid
		}
		cmd.Version, e = ver.Int64()
		if e != nil || cmd.Version < 1 {
			return cmd, records.ErrInvalid
		}
	}
	if raw, exists := m["related"]; exists {
		nodes, ok := raw.([]any)
		if !ok || len(nodes) > records.MaxRelated {
			return cmd, records.ErrInvalid
		}
		for _, item := range nodes {
			node, ok := item.(map[string]any)
			if !ok || len(node) < 3 || len(node) > 4 {
				return cmd, records.ErrInvalid
			}
			key, _ := node["object"].(string)
			id, _ := node["id"].(string)
			vals, ok := node["values"].(map[string]any)
			if !metadata.ValidObjectKey(key) || !records.ValidID(id) || !ok {
				return cmd, records.ErrInvalid
			}
			var version int64
			if raw, exists := node["version"]; exists {
				n, ok := raw.(json.Number)
				if !ok {
					return cmd, records.ErrInvalid
				}
				version, e = n.Int64()
				if e != nil || version < 1 {
					return cmd, records.ErrInvalid
				}
			} else if len(node) != 3 {
				return cmd, records.ErrInvalid
			}
			cmd.Related = append(cmd.Related, records.Node{Object: key, ID: id, Values: vals, Version: version})
		}
	}
	return cmd, nil
}
