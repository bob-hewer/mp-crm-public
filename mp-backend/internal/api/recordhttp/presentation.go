package recordhttp

import (
	"crypto/sha256"
	"encoding/json"
	"net/http"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/presentation"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func (h *Handler) executePresentation(w http.ResponseWriter, r *http.Request, p iam.Principal, op string) (Result, error) {
	if p.KeyID != "" || r.URL.RawQuery != "" {
		return Result{}, records.ErrInvalid
	}
	body, err := readCommandObject(w, r)
	if err != nil {
		return Result{}, err
	}
	if op == "kanban/move" || op == "calendar/move" {
		return h.moveRecord(r, p, op, body)
	}
	if len(r.Header.Values("Idempotency-Key")) != 0 {
		return Result{}, records.ErrInvalid
	}
	repo, ok := h.Repository.(presentation.Repository)
	if !ok {
		return Result{}, records.ErrUnavailable
	}
	ctx := r.Context()
	switch op {
	case "kanban":
		board, err := decodeBoard(body)
		if err != nil {
			return Result{}, err
		}
		page, err := repo.Kanban(ctx, p, board)
		return Result{200, page}, err
	case "calendar":
		calendar, err := decodeCalendar(body)
		if err != nil {
			return Result{}, err
		}
		page, err := repo.Calendar(ctx, p, calendar)
		return Result{200, page}, err
	case "analytics":
		dataset, err := decodeDataset(body)
		if err != nil {
			return Result{}, err
		}
		page, err := repo.Analytics(ctx, p, dataset)
		return Result{200, page}, err
	}
	return Result{}, records.ErrInvalid
}

// Keep exact names, distinguish absent fields from explicit null, and use
// the same decoder for nested queries as for POST /records/{object}/query.
func viewText(m map[string]any, name string, dst *string) bool {
	v, ok := m[name].(string)
	delete(m, name)
	*dst = v
	return ok && v != ""
}
func optionalText(m map[string]any, name string, dst *string) bool {
	if _, ok := m[name]; !ok {
		return true
	}
	return viewText(m, name, dst)
}
func viewSelection(m map[string]any, object *string, q *records.Query, membership **presentation.Membership) bool {
	if !viewText(m, "object", object) || !metadata.ValidObjectKey(*object) {
		return false
	}
	if raw, present := m["membersOf"]; present {
		delete(m, "membersOf")
		source, _ := raw.(map[string]any)
		var members presentation.Membership
		if !viewText(source, "object", &members.Object) || !metadata.ValidObjectKey(members.Object) ||
			!viewText(source, "field", &members.Field) || !fieldKey.MatchString(members.Field) {
			return false
		}
		row, ok := decodeVersionedID(source)
		if !ok {
			return false
		}
		members.ID, members.Version = row.ID, row.Version
		*membership = &members
	}
	raw, present := m["query"]
	if !present {
		return true
	}
	delete(m, "query")
	query, ok := raw.(map[string]any)
	if !ok {
		return false
	}
	var err error
	*q, err = decodeQuery(query, false)
	return err == nil && q.Source == nil && q.CandidateField == "" && !q.CountOnly
}

func decodeBoard(m map[string]any) (presentation.Board, error) {
	var b presentation.Board
	if raw, present := m["manual"]; present {
		manual, ok := raw.(bool)
		if !ok {
			return b, records.ErrInvalid
		}
		b.Manual = manual
		delete(m, "manual")
	}
	cols, _ := m["columns"].([]any)
	if !viewSelection(m, &b.Object, &b.Query, &b.MembersOf) || !viewText(m, "groupBy", &b.GroupBy) ||
		len(m) != 1 || len(cols) == 0 || len(cols) > presentation.MaxColumns {
		return b, records.ErrInvalid
	}
	for _, raw := range cols {
		col, _ := raw.(map[string]any)
		val, present := col["value"]
		c := presentation.Column{Value: val}
		if !present || !optionalText(col, "cursor", &c.Cursor) || len(col) != 1 {
			return b, records.ErrInvalid
		}
		b.Columns = append(b.Columns, c)
	}
	return b, nil
}

func decodeCalendar(m map[string]any) (presentation.Calendar, error) {
	var c presentation.Calendar
	list, _ := m["sources"].([]any)
	if !viewText(m, "from", &c.From) || !viewText(m, "to", &c.To) || !viewText(m, "timeZone", &c.TimeZone) ||
		len(m) != 1 || len(list) == 0 || len(list) > presentation.MaxSources {
		return c, records.ErrInvalid
	}
	for _, raw := range list {
		entry, _ := raw.(map[string]any)
		var s presentation.Source
		if value, ok := entry["preferRoot"]; ok {
			var valid bool
			s.PreferRoot, valid = value.(bool)
			if !valid {
				return c, records.ErrInvalid
			}
			delete(entry, "preferRoot")
		}
		if !viewSelection(entry, &s.Object, &s.Query, &s.MembersOf) || s.Query.RelatedFields != nil ||
			!viewText(entry, "startField", &s.StartField) ||
			!optionalText(entry, "endField", &s.EndField) || !optionalText(entry, "titleField", &s.TitleField) ||
			!optionalText(entry, "allDayField", &s.AllDayField) || !optionalText(entry, "durationField", &s.DurationField) ||
			!optionalText(entry, "colorField", &s.ColorField) || len(entry) != 0 {
			return c, records.ErrInvalid
		}
		c.Sources = append(c.Sources, s)
	}
	return c, nil
}

func decodeDataset(m map[string]any) (presentation.Dataset, error) {
	var d presentation.Dataset
	if !viewSelection(m, &d.Object, &d.Query, &d.MembersOf) || !viewText(m, "kind", &d.Kind) || !optionalText(m, "recordId", &d.RecordID) {
		return d, records.ErrInvalid
	}
	for key, value := range m {
		switch key {
		case "pipelineMetric":
			source, _ := value.(map[string]any)
			var metric presentation.PipelineMetric
			if !viewText(source, "operation", &metric.Operation) || !viewText(source, "field", &metric.Field) ||
				!optionalText(source, "pipeline", &metric.Pipeline) || !optionalText(source, "stage", &metric.Stage) ||
				!optionalText(source, "from", &metric.From) || !optionalText(source, "to", &metric.To) || len(source) != 0 {
				return d, records.ErrInvalid
			}
			d.PipelineMetric = &metric
		case "before":
			n, ok := parseVersion(value)
			if !ok {
				return d, records.ErrInvalid
			}
			d.Before = n
		case "groupBy":
			fields, _ := value.([]any)
			if len(fields) == 0 || len(fields) > presentation.MaxDimensions {
				return d, records.ErrInvalid
			}
			for _, raw := range fields {
				field, ok := raw.(string)
				if !ok || field == "" {
					return d, records.ErrInvalid
				}
				d.GroupBy = append(d.GroupBy, field)
			}
		case "measures":
			measures, _ := value.([]any)
			if len(measures) == 0 || len(measures) > presentation.MaxMeasures {
				return d, records.ErrInvalid
			}
			for _, raw := range measures {
				item, _ := raw.(map[string]any)
				var measure presentation.Measure
				if !viewText(item, "op", &measure.Op) || !optionalText(item, "field", &measure.Field) || len(item) != 0 {
					return d, records.ErrInvalid
				}
				d.Measures = append(d.Measures, measure)
			}
		default:
			return d, records.ErrInvalid
		}
	}
	return d, d.Validate()
}

func (h *Handler) moveRecord(r *http.Request, p iam.Principal, op string, m map[string]any) (Result, error) {
	keys := r.Header.Values("Idempotency-Key")
	if len(keys) != 1 || !records.ValidReplayKey(keys[0]) {
		return Result{}, records.ErrInvalid
	}
	raw, err := json.Marshal([]any{r.Method, r.URL.Path, m})
	if err != nil {
		return Result{}, err
	}
	version, ok := parseVersion(m["version"])
	delete(m, "version")
	target := presentation.Target{Version: version}
	if !ok || !viewText(m, "object", &target.Object) || !metadata.ValidObjectKey(target.Object) ||
		!viewText(m, "id", &target.ID) || !records.ValidID(target.ID) {
		return Result{}, records.ErrInvalid
	}
	var build func(*metadata.Catalog) (records.Change, error)
	var manual *presentation.BoardMove
	switch op {
	case "kanban/move":
		move := presentation.BoardMove{Target: target}
		value, present := m["value"]
		delete(m, "value")
		move.Value = value
		if raw, exists := m["values"]; exists {
			move.Values, _ = raw.(map[string]any)
			if move.Values == nil {
				return Result{}, records.ErrInvalid
			}
			delete(m, "values")
		}
		if raw, present := m["position"]; present {
			pos, _ := raw.(map[string]any)
			v, ok := parseVersion(pos["boardVersion"])
			delete(pos, "boardVersion")
			where := &presentation.BoardPosition{BoardVersion: v}
			if !ok || !optionalText(pos, "before", &where.Before) || !optionalText(pos, "after", &where.After) {
				return Result{}, records.ErrInvalid
			}
			if _, present := pos["modelRevision"]; present {
				where.Values, _ = pos["values"].(map[string]any)
				delete(pos, "values")
				if where.Values == nil || !viewText(pos, "modelRevision", &where.ModelRevision) {
					return Result{}, records.ErrInvalid
				}
			}
			if len(pos) != 0 {
				return Result{}, records.ErrInvalid
			}
			delete(m, "position")
			move.Position = where
			manual = &move
		}
		if order, exists := m["order"]; exists {
			if order == nil || !viewText(m, "orderField", &move.OrderField) {
				return Result{}, records.ErrInvalid
			}
			move.Order = order
			delete(m, "order")
		}
		if !present || !viewText(m, "groupBy", &move.GroupBy) || !optionalText(m, "taskOutcome", &move.TaskOutcome) {
			return Result{}, records.ErrInvalid
		}
		if move.Object == "Task" && move.GroupBy == "status" && move.Position != nil && move.Position.ModelRevision == "" {
			backlog, err := takeBookingBacklog(m)
			if err != nil {
				return Result{}, err
			}
			move.BookingBacklog = backlog
			move.Rebook, err = takeRebooking(m)
			if err != nil {
				return Result{}, err
			}
		}
		if len(m) != 0 {
			return Result{}, records.ErrInvalid
		}
		build = move.Change
	case "calendar/move":
		move := presentation.CalendarMove{Target: target}
		if !viewText(m, "startField", &move.StartField) || !viewText(m, "start", &move.Start) ||
			!optionalText(m, "durationField", &move.DurationField) || !optionalText(m, "dayZone", &move.DayZone) ||
			!optionalText(m, "endField", &move.EndField) || !optionalText(m, "end", &move.End) || len(m) != 0 {
			return Result{}, records.ErrInvalid
		}
		build = move.Change
	default:
		return Result{}, records.ErrInvalid
	}
	replay := records.ReplayCommand{Key: keys[0], Object: target.Object, Action: "update", ReadRequired: true, Fingerprint: sha256.Sum256(raw)}
	return h.executeReplay(r.Context(), p, replay, func(pinned *Handler) (Result, error) {
		if manual != nil {
			writer, ok := pinned.Repository.(presentation.BoardWriter)
			if !ok {
				return Result{}, records.ErrUnavailable
			}
			row, err := writer.MoveBoard(r.Context(), p, *manual)
			return Result{200, row}, err
		}
		cmd, err := build(pinned.Snapshot())
		if err != nil {
			return Result{}, err
		}
		row, err := pinned.Repository.Update(r.Context(), p, target.Object, target.ID, cmd)
		return Result{200, row}, err
	})
}
