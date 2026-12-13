package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/document"
	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/utils/jsonutil"
)

// members reads the same physical FK or edge table for either public endpoint.
// Deleted rows retain their edges for retention but cannot be returned or linked.
func (t *recordTx) members(anchor records.Ref, field string) ([]records.Ref, error) {
	b, ok := t.cat.RelationBinding(anchor.Object, field)
	if !ok {
		return nil, records.ErrInvalid
	}
	return t.boundMembers(anchor, b)
}
func (t *recordTx) boundMembers(anchor records.Ref, b metadata.RelationBinding) ([]records.Ref, error) {
	grouped, err := t.membersByAnchor([]string{anchor.ID}, b)
	return grouped[anchor.ID], err
}
func (t *recordTx) membersByAnchor(ids []string, b metadata.RelationBinding) (map[string][]records.Ref, error) {
	return t.membersBetween(ids, b, nil)
}

// A logical inverse reads the same physical pair in the opposite direction.
func relationStorage(b metadata.RelationBinding) (table, anchor, member string) {
	table, anchor, member = objectTable(b.OwnerObject), "id", attr(b.OwnerField+"Id")
	if b.OwnerCardinality == "many" || b.OwnerCardinality == "parents" {
		table, anchor, member = edgeTable(b.OwnerObject, b.OwnerField), "source_id", "target_id"
	}
	if b.Reversed {
		anchor, member = member, anchor
	}
	return table, anchor, member
}

// When targets is supplied, read only edges between the tracked identities.
func (t *recordTx) membersBetween(ids []string, b metadata.RelationBinding, targets []string) (map[string][]records.Ref, error) {
	return t.readMembers(ids, b, targets, 0)
}

func (t *recordTx) readMembers(ids []string, b metadata.RelationBinding, targets []string, limit int) (map[string][]records.Ref, error) {
	from, key, value := relationStorage(b)
	stmt := "SELECT e." + key + "::text,i.object_key,i.id::text FROM " + from + " e JOIN " + accountIdentities + " i ON i.id=e." + value + " LEFT JOIN " + lifecycle + " l ON l.id=i.id WHERE e." + key + " IN (SELECT unnest($1::text[])::uuid) AND (i.object_key='User' OR l.version IS NOT NULL) AND l.deleted_at IS NULL"
	args := []any{ids}
	if targets != nil {
		stmt += " AND i.id IN (SELECT unnest($2::text[])::uuid)"
		args = append(args, targets)
	}
	stmt += " ORDER BY e." + key + ",i.object_key,i.id"
	if limit > 0 {
		stmt += " LIMIT " + addArg(&args, limit)
	}
	rows, err := t.Query(t.ctx, stmt, args...)
	if err != nil {
		return nil, err
	}
	grouped := map[string][]records.Ref{}
	var anchor string
	var target records.Ref
	_, err = pgx.ForEachRow(rows, []any{&anchor, &target.Object, &target.ID}, func() error { grouped[anchor] = append(grouped[anchor], target); return nil })
	return grouped, err
}

// A display name is authorized on the source relation. The title must
// still be a field this transport may expose under the published metadata.
func (t *recordTx) relationTitle(object string) string {
	var title string
	if !t.cat.ObjectUse(object).Visible ||
		json.Unmarshal(t.defs.Objects[object].Settings["titleField"], &title) != nil ||
		!records.ReadableField(t.cat, t.actor, object, title) ||
		!t.cat.AttributeUse(object, title).Visible {
		return ""
	}
	return title
}

func (t *recordTx) linkItems(ids []string, object, field string, attrs []metadata.Attribute, plan *selection) (map[string][]records.Item, error) {
	b, _ := t.cat.RelationBinding(object, field)
	members, err := t.membersByAnchor(ids, b)
	if err != nil {
		return nil, err
	}
	for _, id := range ids {
		if c := t.history[id]; c != nil && c.projecting {
			if _, tracked := c.After.Links[field]; tracked {
				// Keep identities before row-level filtering. A non-nil empty
				// slice records a read that found the last member removed.
				c.After.Links[field] = append([]records.Ref{}, members[id]...)
			}
		}
	}
	grouped := map[string]map[string]bool{}
	for _, refs := range members {
		for _, r := range refs {
			if !slices.Contains(t.defs.Objects[object].Relations[field].Targets, r.Object) {
				return nil, fmt.Errorf("stored relation target does not match %s.%s", object, field)
			}

			if grouped[r.Object] == nil {
				grouped[r.Object] = map[string]bool{}
			}
			grouped[r.Object][r.ID] = true
		}
	}
	labels := map[string]records.RelationLabel{}
	visible := map[string]bool{}
	// Load the title and row predicate together for every target type. Only
	// a readable target can contribute an identity. A title may also be
	// projected on its own through the source's name attribute.
	for _, obj := range sortedKeys(grouped) {
		err := t.allow(obj, "read")
		if err != nil && !errors.Is(err, records.ErrForbidden) && !errors.Is(err, records.ErrNotFound) {
			return nil, err
		}
		readable := err == nil
		title := t.relationTitle(obj)
		labelColumn := "NULL::text"
		if title != "" {
			labelColumn = "o." + attr(title)
		} else if !readable {
			continue
		}
		args := []any{sortedKeys(grouped[obj])}
		decision := t.decisions[obj]
		picture, err := t.recordPicture(obj, plan)
		if err != nil {
			return nil, err
		}
		mask := "0"
		if readable {
			scopes := decision.Scopes("read")
			if picture.field != "" {
				scopes = decision.RequiredScopes("read")
			}
			mask = t.scopeExpr(obj, decision, scopes, &args)
		}
		stmt := "SELECT o.id::text," + labelColumn + "," + mask
		var id string
		var name *string
		var matched metadata.RowScopes
		var variant *fieldtypes.ImageVariant
		dest := []any{&id, &name, &matched}
		if picture.field != "" {
			stmt += "," + picture.column()
			dest = append(dest, &variant)
		}
		condition := t.taskVisibility(obj, decision, &args)
		rows, err := t.Query(t.ctx, stmt+" FROM "+objectTable(obj)+" o WHERE o.id IN (SELECT unnest($1::text[])::uuid) AND "+condition, args...)
		if err != nil {
			return nil, err
		}
		_, err = pgx.ForEachRow(rows, dest, func() error {
			canRead := readable && decision.Permits("read", matched, "")
			visible[id] = canRead
			label := records.RelationLabel{Name: name, AvatarRequiresOpen: plan.deletedAt != nil}
			// A closed link carries only the small rendition authorized
			// through its source label. Readable rows retain field-level ACLs.
			if variant != nil && (!canRead || decision.PermitsValue("read", matched, picture.field, picture.field)) {
				if picture.mode == "avatar" {
					label.Avatar = variant
				} else if canRead {
					label.Cover = variant
				}
			}
			labels[id] = label
			return nil
		})
		if err != nil {
			return nil, err
		}
	}
	out := map[string][]records.Item{}
	for anchor, refs := range members {
		for _, r := range refs {
			if !visible[r.ID] {
				if label := labels[r.ID]; label.Name != nil {
					out[anchor] = append(out[anchor], records.Item{"name": label})
				}
				continue
			}
			item := records.Item{}
			for _, a := range attrs {
				switch a.Role {
				case "id":
					item[a.Role] = r.ID
				case "type":
					item[a.Role] = r.Object
				case "name":
					item[a.Role] = labels[r.ID]
				default:
					return nil, fmt.Errorf("no relation reader for auxiliary role %q", a.Role)
				}
			}
			out[anchor] = append(out[anchor], item)
		}
	}
	return out, nil
}
func (t *recordTx) read(ref records.Ref) (records.Row, error) { return t.readRecord(ref, false) }

func (t *recordTx) readRecord(ref records.Ref, warnings bool) (records.Row, error) {
	return t.readWithImages(ref, warnings, records.ImageOptions{})
}

func (t *recordTx) readWithImages(ref records.Ref, warnings bool, images records.ImageOptions) (records.Row, error) {
	if !records.ValidID(ref.ID) {
		return records.Row{}, records.ErrInvalid
	}
	page, err := t.projectSelection(ref.Object, []string{ref.ID}, records.ListOptions{ImageOptions: images}, warnings, warnings)
	if err != nil {
		return records.Row{}, err
	}
	if len(page) == 0 {
		return records.Row{}, records.ErrNotFound
	}
	return page[0], nil
}

type recordPageRow struct {
	row    records.Row
	values map[string]any
	scopes metadata.RowScopes
}

// GetMany returns the authorized detail projections in input order. Missing or
// unreadable rows are omitted so callers can enforce their page's own boundary.
func (r *RecordRepository) GetMany(ctx context.Context, p access.Principal, object string, ids []string) ([]records.Row, error) {
	return r.getRows(ctx, p, object, ids, true)
}

// ExportRows keeps the same projection, order and warnings on the worker
// and download paths. Interactive rule hints are outside the export contract.
func (r *RecordRepository) ExportRows(ctx context.Context, p access.Principal, object string, ids []string) ([]records.Row, error) {
	return r.getRows(ctx, p, object, ids, false)
}

func (r *RecordRepository) getRows(ctx context.Context, p access.Principal, object string, ids []string, hints bool) ([]records.Row, error) {
	if len(ids) > records.MaxRequestRecords {
		return nil, records.ErrInvalid
	}
	for _, id := range ids {
		if !records.ValidID(id) {
			return nil, records.ErrInvalid
		}
	}
	var page []records.Row
	err := r.run(ctx, p, func(t *recordTx) error {
		var err error
		page, err = t.projectSelection(object, ids, records.ListOptions{}, true, hints)
		return err
	})
	if err != nil {
		return nil, err
	}
	byID := make(map[string]records.Row, len(page))
	for _, row := range page {
		byID[row.ID] = row
	}
	ordered := make([]records.Row, 0, len(page))
	for _, id := range ids {
		if row, ok := byID[id]; ok {
			ordered = append(ordered, row)
		}
	}
	return ordered, nil
}

func (t *recordTx) readMany(object string, ids []string) ([]records.Row, error) {
	return t.projectRows(object, ids, false)
}

func (t *recordTx) projectRows(object string, ids []string, warnings bool) ([]records.Row, error) {
	return t.projectSelection(object, ids, records.ListOptions{}, warnings, warnings)
}

// With a page limit the projection selects and authorizes rows before pagination
// in the same query. Identifier-based callers keep their explicit selection.
func (t *recordTx) projectSelection(object string, ids []string, options records.ListOptions, warnings, hints bool) ([]records.Row, error) {
	if err := t.allow(object, "read"); err != nil {
		return nil, err
	}
	limit, offset := options.Limit, options.Offset
	if limit == 0 && len(ids) == 0 {
		return []records.Row{}, nil
	}
	plan := t.baseSelection(object)
	plan.skipHints = !hints
	plan.includeAvatar = options.IncludeAvatar
	plan.includeCover = options.IncludeCover
	if limit == 0 {
		plan.from += " AND o.id=ANY(" + addArg(&plan.args, ids) + "::text[]::uuid[])"
	}
	plan.from += " ORDER BY o.id"
	if limit > 0 {
		plan.from += " LIMIT " + addArg(&plan.args, limit) + " OFFSET " + addArg(&plan.args, offset)
	}
	return t.loadSelection(object, &plan, warnings)
}

// baseSelection is shared with counts and cursor pages. All predicates run
// against the same active rows and the same authorization snapshot.
func (t *recordTx) baseSelection(object string) selection {
	// While restoring an older merge target, its unique keys are still
	// released until the merged values are written. Lifecycle remains binding.
	if object == t.mergeRestoreObject {
		return t.lifecycleSelection(object, activeClause(object))
	}
	// Match the partial unique predicate as well as authoritative lifecycle
	// state so normal active queries can reuse the same index.
	return t.lifecycleSelection(object, activeKeyPredicate(object, "o")+activeClause(object))
}

func (t *recordTx) trashSelection(object string) selection {
	return t.lifecycleSelection(object, "l.deleted_at IS NOT NULL")
}

func (t *recordTx) lifecycleSelection(object, condition string) selection {
	d := t.decisions[object]
	args := []any{object}
	mask := t.scopeExpr(object, d, d.RequiredScopes("read"), &args)
	tables := " FROM " + objectTable(object) + " o JOIN " + accountIdentities + " i ON i.id=o.id AND i.object_key=$1 LEFT JOIN " + lifecycle + " l ON l.id=o.id"
	from := " WHERE " + condition
	from += fmt.Sprintf(" AND (%s & %d) <> 0", mask, d.Scopes("read"))
	return selection{args: args, tables: tables, from: from, mask: mask}
}

type selection struct {
	filesReadable      *bool
	includeAvatar      *bool
	includeCover       bool
	skipHints          bool
	source             *records.QuerySource
	args               []any
	tables, from, mask string
	fields             map[string]bool
	sortKeys           []string
	positions          [][]*string
	deletedAt          []time.Time
}

// Preview columns carry only the stored variant descriptor. The original
// and crop remain part of the ordinary, independently requested field.
type recordPicture struct{ field, mode string }

func (p recordPicture) column() string {
	path := "'{image,small}'"
	if p.mode == "cover" {
		path = "'{image,preview}'"
	}
	return "o." + attr(p.field) + " #> " + path
}

func (t *recordTx) recordPicture(object string, plan *selection) (recordPicture, error) {
	field, mode := t.cat.RecordImage(object)
	if field == "" || (mode == "avatar" && plan.includeAvatar != nil && !*plan.includeAvatar) ||
		(mode == "cover" && !plan.includeCover) || !records.ReadableField(t.cat, t.actor, object, field) ||
		!t.cat.AttributeUse(object, field).Visible {
		return recordPicture{}, nil
	}
	if plan.filesReadable == nil {
		err := t.fileGrant("read")
		if err != nil && !errors.Is(err, records.ErrForbidden) {
			return recordPicture{}, err
		}
		allowed := err == nil
		plan.filesReadable = &allowed
	}
	if !*plan.filesReadable {
		return recordPicture{}, nil
	}
	return recordPicture{field: field, mode: mode}, nil
}

func (t *recordTx) loadSelection(object string, plan *selection, warnings bool) ([]records.Row, error) {
	obj := t.defs.Objects[object]
	attrs := map[string][]metadata.Attribute{}
	type scanColumn struct {
		key           string
		text, integer bool
	}
	var scanColumns []scanColumn
	guards := map[string]func(metadata.RowScopes) bool{}
	d := t.decisions[object]
	expr := []string{"o.id::text", "COALESCE(l.version,1)", plan.mask}
	expr = append(expr, plan.sortKeys...)
	if plan.deletedAt != nil {
		expr = append(expr, "l.deleted_at")
	}
	offset := len(expr)
	columns := map[string]bool{}
	for _, a := range t.cat.Attributes(object) {
		if plan.fields != nil && !plan.fields[a.Field] {
			continue
		}
		if !d.Permits("read", metadata.AnyScope, a.Field) || !records.ReadableField(t.cat, t.actor, object, a.Field) || !t.cat.AttributeUse(object, a.Key).Visible {
			continue
		}
		ft := t.defs.FieldTypes[obj.Fields[a.Field].Type]
		var computed string
		if a.Kind == "result" {
			guard, err := t.computationAccess(object, a.Field)
			if err != nil {
				return nil, err
			}
			if guard == nil {
				continue
			}
			guards[a.Field] = guard
			calc, ok := t.cat.Computation(object, a.Field)
			if !ok {
				continue
			}
			a.Kind = calc.Program.Result
			if !calc.Stored {
				sql, _, err := computationSQL(t.cat, object, a.Field, "o")
				if err != nil {
					return nil, err
				}
				computed = "(" + sql + ")"
			}
		} else if a.Storage != "column" && ft.Relation == "" {
			continue
		}
		attrs[a.Field] = append(attrs[a.Field], a)
		if ft.Relation != "" {
			continue
		}
		k := a.Key
		if ft.Collection {
			k = a.Field
		}
		if columns[k] {
			continue
		}
		columns[k] = true
		col := "o." + attr(k)
		if computed != "" {
			col = computed
		}
		integer := a.Kind == "integer" && !ft.Collection
		if integer || a.Kind == "decimal" && !ft.Collection {
			col += "::text"
		}
		// PostgreSQL emits exact integer digits. Preserve json.Number for the
		// shared range checks without allocating a JSON decoder per cell.
		directText := integer || !ft.Collection && (a.Kind == "text" || a.Kind == "decimal")
		if !directText {
			col = "to_jsonb(" + col + ")"
		}
		scanColumns = append(scanColumns, scanColumn{k, directText, integer})
		expr = append(expr, col)
	}
	// Attachment reads require an active owner. A trash page can still
	// display images fetched directly from its active linked records.
	var picture recordPicture
	if plan.deletedAt == nil {
		var err error
		picture, err = t.recordPicture(object, plan)
		if err != nil {
			return nil, err
		}
		if picture.field != "" {
			expr = append(expr, picture.column())
		}
	}
	q := "SELECT " + strings.Join(expr, ",") + plan.tables + plan.from
	rows, err := t.Query(t.ctx, q, plan.args...)
	if err != nil {
		return nil, err
	}
	// pgx scans synchronously. Keep the wide destination arrays local to
	// this result set, and retain only decoded values and cursor keys per row.
	dest := make([]any, len(expr))
	raw := make([]json.RawMessage, len(scanColumns))
	text := make([]*string, len(scanColumns))
	for i, col := range scanColumns {
		if col.text {
			dest[offset+i] = &text[i]
		} else {
			dest[offset+i] = &raw[i]
		}
	}
	scanned, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (recordPageRow, error) {
		var out recordPageRow
		dest[0], dest[1], dest[2] = &out.row.ID, &out.row.Version, &out.scopes
		if len(plan.sortKeys) > 0 {
			position := make([]*string, len(plan.sortKeys))
			for i := range position {
				dest[3+i] = &position[i]
			}
			plan.positions = append(plan.positions, position)
		}
		if plan.deletedAt != nil {
			plan.deletedAt = append(plan.deletedAt, time.Time{})
			dest[offset-1] = &plan.deletedAt[len(plan.deletedAt)-1]
		}
		var variant *fieldtypes.ImageVariant
		if picture.field != "" {
			dest[len(dest)-1] = &variant
		}
		if err := row.Scan(dest...); err != nil {
			return out, err
		}
		if variant != nil && d.PermitsValue("read", out.scopes, picture.field, picture.field) {
			if picture.mode == "avatar" {
				out.row.Avatar = variant
			} else {
				out.row.Cover = variant
			}
		}
		out.values = make(map[string]any, len(scanColumns))
		for i, col := range scanColumns {
			if col.text {
				if text[i] != nil {
					if col.integer {
						out.values[col.key] = json.Number(*text[i])
					} else {
						out.values[col.key] = *text[i]
					}
				}
				continue
			}
			if len(raw[i]) == 0 {
				continue
			}
			v, err := jsonutil.ParseValue(raw[i])
			if err != nil {
				return out, err
			}
			out.values[col.key] = v
		}
		return out, nil
	})
	if err != nil {
		return nil, err
	}
	links := map[string]map[string][]records.Item{}
	fields := sortedKeys(attrs)
	for _, field := range fields {
		if t.defs.FieldTypes[obj.Fields[field].Type].Relation != "" {
			allowed := make([]string, 0, len(scanned))
			for _, r := range scanned {
				if d.Permits("read", r.scopes, field) {
					allowed = append(allowed, r.row.ID)
				}
			}
			if len(allowed) == 0 {
				continue
			}
			items, err := t.linkItems(allowed, object, field, attrs[field], plan)
			if err != nil {
				return nil, err
			}
			links[field] = items
		}
	}
	// Detail warnings use the same target-object grants throughout the page.
	warningTargets := map[string]bool{}
	out := make([]records.Row, 0, len(scanned))
	// Projection copies scalar roles into a fresh output map. Reuse the
	// input tuples only, clearing the authorized field set for every row.
	loaded := make(records.AuthorizedValues, len(fields))
	single := make([][]records.Item, len(fields))
	for _, r := range scanned {
		clear(loaded)
		values := r.values
		for index, field := range fields {
			if guard := guards[field]; guard != nil {
				if !guard(r.scopes) {
					continue
				}
				// A virtual calculation may be out of range on a historical
				// row. Keep unrelated fields readable and distinguish failure
				// from an ordinary null result.
				a := attrs[field][0]
				if a.Kind == "decimal" || a.Kind == "integer" {
					if _, ok := records.QueryScalar(a.Kind, values[a.Key]); !ok {
						r.row.Warnings = append(r.row.Warnings, records.FieldError{Object: object, ID: r.row.ID, Field: field, Code: "calculation_overflow", Severity: "warning"})
						continue
					}
				}
			}
			if !d.Permits("read", r.scopes, field) {
				continue
			}
			// Unsupported legacy documents remain in storage pending explicit
			// import. Expose a warning only when the value itself is readable.
			if obj.Fields[field].Type == "rich_text" && values[field] != nil && d.PermitsValue("read", r.scopes, field, field) {
				if _, err := document.Parse(values[field]); err != nil {
					r.row.Warnings = append(r.row.Warnings, records.FieldError{Object: object, ID: r.row.ID, Field: field, Code: "invalid_document", Severity: "warning"})
					continue
				}
			}
			ft := t.defs.FieldTypes[obj.Fields[field].Type]
			if ft.Relation != "" {
				loaded[field] = links[field][r.row.ID]
				continue
			}
			if ft.Collection {
				items, err := storedCollection(field, ft, attrs[field], values[field])
				if err != nil {
					return nil, err
				}
				loaded[field] = items
			} else {
				if single[index] == nil {
					single[index] = []records.Item{{}}
				}
				for _, a := range attrs[field] {
					single[index][0][a.Role] = values[a.Key]
				}
				loaded[field] = single[index]
			}
		}
		err := t.projector.ProjectRow(&r.row, object, loaded, func(field, attribute string) bool { return d.PermitsValue("read", r.scopes, field, attribute) })
		if err != nil {
			return nil, err
		}
		out = append(out, r.row)
	}
	if warnings {
		var in *ruleInputs
		if !plan.skipHints && len(t.dynamic[object]) > 0 {
			in = t.ruleInputs(nil)
			in.page = len(out) > 1
			for i, row := range out {
				ref := records.Ref{Object: object, ID: row.ID}
				in.values[ref] = row.Values
				in.masks[ref] = scanned[i].scopes
			}
		}
		for i := range out {
			row := &out[i]
			ref := records.Ref{Object: object, ID: row.ID}
			if in != nil {
				row.RuleStates, err = in.states(ref)
				if err != nil {
					return nil, err
				}
				problems, err := in.validationWarnings(ref)
				if err != nil {
					return nil, err
				}
				row.Warnings = append(row.Warnings, problems...)
			}
			missing, err := t.requiredWarnings(ref, *row, scanned[i].scopes, warningTargets)
			if err != nil {
				return nil, err
			}
			row.Warnings = append(row.Warnings, missing...)
		}
	}
	return out, nil
}

// Both a current record and its history use the same stored collection
// representation. Attribute grants apply inside each tuple at projection.
func storedCollection(field string, ft metadata.FieldType, attrs []metadata.Attribute, value any) ([]records.Item, error) {
	if value == nil {
		return nil, nil
	}
	items, ok := value.([]any)
	if !ok {
		return nil, fmt.Errorf("stored %s is not a collection", field)
	}
	out := make([]records.Item, 0, len(items))
	for _, v := range items {
		item := records.Item{}
		if len(ft.Attributes) == 1 {
			item[attrs[0].Role] = v
		} else {
			tuple, ok := v.(map[string]any)
			if !ok {
				return nil, fmt.Errorf("malformed collection %s", field)
			}
			for _, a := range attrs {
				role, ok := tuple[a.Role]
				if !ok {
					return nil, fmt.Errorf("missing collection role %s.%s", field, a.Role)
				}
				item[a.Role] = role
			}
		}
		out = append(out, item)
	}
	return out, nil
}
