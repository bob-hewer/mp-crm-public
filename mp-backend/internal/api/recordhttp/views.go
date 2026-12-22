package recordhttp

import (
	"encoding/json"
	"net/http"
	"net/url"

	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func matchViews(route Route, parts []string) (Route, bool) {
	route.views = true
	switch {
	case len(parts) == 2:
		route.Methods = "GET, POST"
	case len(parts) == 3 && parts[2] == "preferences":
		route.Methods, route.viewPreferences = "PUT", true
	case len(parts) == 3 && records.ValidID(parts[2]):
		route.Methods, route.ID = "PUT, DELETE", parts[2]
	case len(parts) == 4 && records.ValidID(parts[2]) && parts[3] == "share":
		route.Methods, route.ID, route.shareView = "POST", parts[2], true
	default:
		return Route{}, false
	}
	return route, true
}

func (h *Handler) executeViews(w http.ResponseWriter, r *http.Request, p iam.Principal, route Route, q url.Values) (Result, error) {
	repo, ok := h.Repository.(records.ViewRepository)
	if !ok {
		return Result{}, records.ErrUnavailable
	}
	if len(r.Header.Values("Idempotency-Key")) != 0 || len(q) != 0 && r.Method != "DELETE" {
		return Result{}, records.ErrInvalid
	}
	switch r.Method {
	case "GET":
		if !emptyBody(r) {
			return Result{}, records.ErrInvalid
		}
		out, err := repo.Views(r.Context(), p, route.Object)
		return Result{http.StatusOK, out}, err
	case "DELETE":
		version, valid := number(q, "version", 0, 1, 1<<63-1)
		if !valid || version == 0 || !onlyQuery(q, "version") || !emptyBody(r) {
			return Result{}, records.ErrInvalid
		}
		return Result{http.StatusNoContent, nil}, repo.DeleteView(r.Context(), p, route.Object, route.ID, version)
	}
	body, err := readCommandObject(w, r)
	if err != nil {
		return Result{}, err
	}
	var version int64
	if r.Method == "PUT" || route.shareView {
		n, ok := body["version"].(json.Number)
		if !ok {
			return Result{}, records.ErrInvalid
		}
		version, err = n.Int64()
		if err != nil || version < 0 || !route.viewPreferences && version == 0 {
			return Result{}, records.ErrInvalid
		}
		delete(body, "version")
	}
	if route.shareView {
		recipient, _ := body["recipientId"].(string)
		if len(body) != 1 || !records.ValidID(recipient) || recipient == p.SubjectID {
			return Result{}, records.ErrInvalid
		}
		return Result{http.StatusNoContent, nil}, repo.ShareView(r.Context(), p, route.Object, route.ID, version, recipient)
	}
	if route.viewPreferences {
		settings, err := decodeViewPreferences(body, version)
		if err != nil {
			return Result{}, err
		}
		out, err := repo.SetViewPreferences(r.Context(), p, route.Object, settings)
		return Result{http.StatusOK, out}, err
	}
	spec, err := decodeView(body, p.KeyID == "")
	if err != nil {
		return Result{}, err
	}
	if r.Method == "POST" {
		view, err := repo.CreateView(r.Context(), p, route.Object, spec)
		return Result{http.StatusCreated, view}, err
	}
	view, err := repo.ReplaceView(r.Context(), p, route.Object, route.ID, version, spec)
	return Result{http.StatusOK, view}, err
}

func decodeView(body map[string]any, browser bool) (records.ViewSpec, error) {
	var v records.ViewSpec
	name, _ := body["name"].(string)
	scope, _ := body["scope"].(string)
	v.Name, v.Scope = name, scope
	query := make(map[string]any)
	for key, value := range body {
		switch key {
		case "name", "scope":
		case "smartFilter", "replaceFilter":
			flag, ok := value.(bool)
			if !ok {
				return v, records.ErrInvalid
			}
			if key == "smartFilter" {
				v.SmartFilter = flag
			} else {
				v.ReplaceFilter = flag
			}
		case "filter", "sort":
			query[key] = value
		case "builtin":
			v.Builtin, _ = value.(string)
			if !browser || v.Builtin == "" {
				return v, records.ErrInvalid
			}
		case "taskBoard":
			v.TaskBoard, _ = value.(string)
			if !browser || v.TaskBoard == "" {
				return v, records.ErrInvalid
			}
		case "display":
			if _, ok := value.(map[string]any); !browser || !ok {
				return v, records.ErrInvalid
			}
			display, err := json.Marshal(value)
			if err != nil {
				return v, records.ErrInvalid
			}
			v.Display = display
		case "columns":
			columns, ok := value.([]any)
			if !ok || len(columns) == 0 || len(columns) > 1000 {
				return v, records.ErrInvalid
			}
			for _, raw := range columns {
				column, err := decodeViewColumn(raw)
				if err != nil {
					return v, err
				}
				v.Columns = append(v.Columns, column)
			}
		default:
			return v, records.ErrInvalid
		}
	}
	// decodeQuery erases the difference between an omitted and an empty sort.
	if _, present := query["sort"]; present && v.SmartFilter {
		return v, records.ErrInvalid
	}
	q, err := decodeQuery(query, false)
	if err != nil {
		return v, err
	}
	v.Filter, v.Sort = q.Filter, q.Sort
	return v, v.Validate()
}

func decodeViewColumn(raw any) (records.ViewColumn, error) {
	var c records.ViewColumn
	item, ok := raw.(map[string]any)
	if !ok {
		return c, records.ErrInvalid
	}
	for key, value := range item {
		switch key {
		case "field":
			c.Field, ok = value.(string)
			ok = ok && fieldKey.MatchString(c.Field)
		case "hidden":
			c.Hidden, ok = value.(bool)
		case "pinned":
			c.Pinned, ok = value.(string)
			ok = ok && c.Pinned != ""
		case "width":
			n, valid := value.(json.Number)
			if !valid {
				return c, records.ErrInvalid
			}
			width, err := n.Int64()
			c.Width = int(width)
			ok = err == nil && width > 0 && int64(c.Width) == width
		default:
			return c, records.ErrInvalid
		}
		if !ok {
			return c, records.ErrInvalid
		}
	}
	return c, nil
}

func decodeViewPreferences(body map[string]any, version int64) (records.ViewPreferences, error) {
	p := records.ViewPreferences{Version: version}
	items, ok := body["favorites"].([]any)
	if !ok {
		return p, records.ErrInvalid
	}
	p.Favorites = make([]string, len(items))
	for i, value := range items {
		p.Favorites[i], _ = value.(string)
	}
	if raw, found := body["defaultId"]; found {
		p.DefaultID, _ = raw.(string)
		if p.DefaultID == "" || len(body) != 2 {
			return p, records.ErrInvalid
		}
	} else if len(body) != 1 {
		return p, records.ErrInvalid
	}
	return p, p.Validate()
}
