package recordhttp

import (
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"regexp"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/utils/jsonutil"
)

var errTooLarge = errors.New("record request too large")
var assignmentRevision = regexp.MustCompile(`^[0-9a-f]{64}$`)
var errMedia = errors.New("unsupported media type")

func readCommandObject(w http.ResponseWriter, r *http.Request) (map[string]any, error) {
	b, e := readJSONBody(w, r, 1<<20)
	if e != nil {
		return nil, e
	}
	m, e := jsonutil.ParseObject(b)
	if e != nil {
		return nil, records.ErrInvalid
	}
	return m, nil
}

func readJSONBody(w http.ResponseWriter, r *http.Request, limit int64) ([]byte, error) {
	types := r.Header.Values("Content-Type")
	if len(types) != 1 {
		return nil, errMedia
	}
	mt, _, e := mime.ParseMediaType(types[0])
	if e != nil || mt != "application/json" {
		return nil, errMedia
	}
	b, e := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
	if e != nil {
		var large *http.MaxBytesError
		if errors.As(e, &large) {
			return nil, errTooLarge
		}
		return nil, records.ErrInvalid
	}
	return b, nil
}

func readChange(w http.ResponseWriter, r *http.Request, route Route, browser bool) (records.Change, error) {
	m, e := readCommandObject(w, r)
	if e != nil {
		return records.Change{}, e
	}
	var cmd records.Change
	create := route.Action(r.Method) == "create"
	var backlog bool
	if route.Object == "Task" && route.Field == "" && (create || r.Method == "PATCH") {
		backlog, e = takeBookingBacklog(m)
		if e != nil {
			return cmd, e
		}
	}
	var rebook *records.Rebooking
	if route.Object == "Task" && route.Field == "" && r.Method == "PATCH" && route.Action(r.Method) == "update" {
		rebook, e = takeRebooking(m)
		if e != nil {
			return cmd, e
		}
	}
	var columnRules *records.ColumnRules
	if value, supplied := m["columnRules"]; supplied && browser && route.Object == "TaskStage" && route.Field == "" && (create || r.Method == "PATCH" && route.Action(r.Method) == "update") {
		raw, _ := value.(map[string]any)
		if len(raw) == 0 {
			return cmd, records.ErrInvalid
		}
		for key, value := range raw {
			list, ok := value.([]any)
			if (key == "required" || key == "exitRequired") && ok && len(list) <= 200 {
				continue
			}
			if key == "disabledTargets" && ok && len(list) <= 1000 {
				continue
			}
			if key == "entryAutomations" || key == "exitAutomations" {
				if !ok || len(list) > 30 {
					return cmd, records.ErrInvalid
				}
				for _, member := range list {
					binding, _ := member.(map[string]any)
					if len(binding) != 2 || binding["key"] == nil || binding["phase"] == nil {
						return cmd, records.ErrInvalid
					}
				}
				continue
			}
			if key != "entry" && key != "exit" || !ok || len(list) > 100 {
				return cmd, records.ErrInvalid
			}
		}
		encoded, err := json.Marshal(raw)
		if err != nil || json.Unmarshal(encoded, &columnRules) != nil {
			return cmd, records.ErrInvalid
		}
		delete(m, "columnRules")
	}
	listAccess := r.Method == "PATCH" && route.Object == "TaskList" && route.Field == "" && route.Action(r.Method) == "update"
	for k := range m {
		if !(k == "values" || k == "related" || create && k == "id" || !create && k == "version" || listAccess && k == "assignmentResolution") {
			return cmd, records.ErrInvalid
		}
	}
	cmd, e = decodeChangeValues(m)
	if e != nil {
		return cmd, e
	}
	cmd.ColumnRules = columnRules
	cmd.BookingBacklog = backlog
	cmd.Rebook = rebook
	if value, exists := m["assignmentResolution"]; exists {
		choice, ok := value.(map[string]any)
		revision, _ := choice["revision"].(string)
		target, explicit := choice["assigneeId"]
		id, _ := target.(string)
		if !ok || !assignmentRevision.MatchString(revision) || !explicit || target != nil && !records.ValidID(id) {
			return cmd, records.ErrInvalid
		}
		resolution := &records.AssignmentResolution{Revision: revision, AssigneeID: id}
		if raw, present := choice["rebookings"]; present {
			delete(choice, "rebookings")
			items, _ := raw.(map[string]any)
			if len(items) == 0 || id == "" {
				return cmd, records.ErrInvalid
			}
			resolution.Rebookings = make(map[string]records.Rebooking, len(items))
			for task, item := range items {
				rebook, err := decodeRebooking(item)
				if !records.ValidID(task) || err != nil {
					return cmd, records.ErrInvalid
				}
				resolution.Rebookings[task] = *rebook
			}
		}
		if len(choice) != 2 {
			return cmd, records.ErrInvalid
		}
		cmd.AssignmentResolution = resolution
	}
	if id, exists := m["id"]; exists {
		var ok bool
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
	return cmd, nil
}

// Draft patches and direct record commands share the exact same related-node
// and scalar JSON representations; their revision fences are independent.
func decodeChangeValues(m map[string]any) (records.Change, error) {
	var cmd records.Change
	var ok bool
	cmd.Values, ok = m["values"].(map[string]any)
	if !ok {
		return cmd, records.ErrInvalid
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
				var e error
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
