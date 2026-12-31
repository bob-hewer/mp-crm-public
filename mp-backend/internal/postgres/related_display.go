package postgres

import (
	"errors"
	"slices"
	"strings"

	"mpcrm/internal/core/expressions/formula"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// Bind once per request. A plan belongs to one catalog and one membership.
// Each fetch below still applies the row predicate and the attribute grants.
type displayHop struct {
	field, target, id, discriminator string
}
type displayPath struct {
	key, prefix, object, field string
	steps                      []displayHop
	outputs                    []string
}
type relatedPlan struct {
	paths []displayPath
	memo  displayMemo
	// Relations requested only as a means to access a related value.
	transport map[string]bool
}

func (t *recordTx) displayPlan(object string, keys []string) (*relatedPlan, error) {
	if len(keys) == 0 {
		return nil, nil
	}
	if !records.ValidRelatedFields(keys) {
		return nil, records.ErrInvalid
	}
	plan := new(relatedPlan)
	for _, key := range keys {
		path, ok, err := t.bindDisplayField(object, key)
		if err != nil {
			return nil, err
		}
		if ok {
			plan.paths = append(plan.paths, path)
		}
	}
	if len(plan.paths) == 0 {
		return nil, nil
	}
	return plan, nil
}

func (t *recordTx) bindDisplayField(object, key string) (displayPath, bool, error) {
	path := displayPath{key: key, object: object}
	parts := strings.Split(key, ".")
	path.field = parts[len(parts)-1]
	path.prefix = strings.TrimSuffix(key, path.field)
	for _, part := range parts[:len(parts)-1] {
		field, target, ok := t.cat.DisplayLink(path.object, part)
		if !ok {
			return path, false, records.ErrInvalid
		}
		if !records.ReadableField(t.cat, t.actor, path.object, field) {
			return path, false, nil
		}
		hop := displayHop{field: field, target: target}
		for _, a := range t.editorFields[path.object][field] {
			if a.Storage != "reference" {
				continue
			}
			if !t.cat.AttributeUse(path.object, a.Key).Visible || !t.decisions[path.object].PermitsValue("read", metadata.PotentialScopes, field, a.Key) {
				return path, false, nil
			}
			switch a.Role {
			case "id":
				hop.id = a.Key
			case "type":
				hop.discriminator = a.Key
			}
		}
		if hop.id == "" {
			return path, false, nil
		}
		if err := t.allow(target, "read"); err != nil {
			if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
				return path, false, nil
			}
			return path, false, err
		}
		path.steps = append(path.steps, hop)
		path.object = target
	}
	f, ok := t.defs.Objects[path.object].Fields[path.field]
	typ := t.defs.FieldTypes[f.Type]
	if !ok || typ.Relation != "" {
		return path, false, records.ErrInvalid
	}
	if !records.ReadableField(t.cat, t.actor, path.object, path.field) {
		return path, false, nil
	}
	for _, a := range t.editorFields[path.object][path.field] {
		if t.cat.AttributeUse(path.object, a.Key).Visible && t.decisions[path.object].PermitsValue("read", metadata.PotentialScopes, path.field, a.Key) {
			if typ.Collection {
				path.outputs = []string{path.field}
				break
			}
			path.outputs = append(path.outputs, a.Key)
		}
	}
	return path, len(path.outputs) > 0, nil
}

// Reuse field codecs and public settings, never executable programs, private
// dependencies, write hints or local filter capabilities from a target.
func (t *recordTx) describeRelated(view *records.RecordSchema, keys []string) error {
	plan, err := t.displayPlan(view.Object, keys)
	if err != nil || plan == nil {
		return err
	}
	view.RelatedFields = map[string]records.FieldDescription{}
	for _, p := range plan.paths {
		desc, err := t.describeRecordField(p.object, p.field, t.editorFields[p.object][p.field], false)
		if err != nil {
			return err
		}
		if len(desc.Attributes) == 0 {
			continue
		}
		desc.Program = nil
		for i := range desc.Attributes {
			a := &desc.Attributes[i]
			a.Key = p.prefix + a.Key
			a.Sortable = false
			a.Operators = nil
			a.FilterTargets = nil
		}
		view.RelatedFields[p.key] = desc
	}
	return nil
}

func (p *relatedPlan) includeLinks(fields map[string]bool) {
	if p == nil || fields == nil {
		return
	}
	for _, path := range p.paths {
		key := path.steps[0].field
		if !fields[key] {
			if p.transport == nil {
				p.transport = map[string]bool{}
			}
			p.transport[key] = true
			fields[key] = true
		}
	}
}

func (p *relatedPlan) removeLinks(t *recordTx, object string, rows []records.Row) {
	for field := range p.transport {
		for i := range rows {
			delete(rows[i].RelationAccess, field)
			for _, a := range t.editorFields[object][field] {
				delete(rows[i].Values, a.Key)
			}
		}
	}
}

type displayRequest struct {
	root int
	path *displayPath
	ref  records.Ref
}

// Only multipart pages reuse projections, within one authorized snapshot.
// Retain the next edge or the output already in the page, never the entire
// target batch (which may contain large, unrelated columns).
type displayLookup struct {
	path  *displayPath
	id    string
	depth int
}
type displayResult struct {
	next   records.Ref
	values map[string]any
}
type displayMemo map[displayLookup]displayResult

func (req displayRequest) copyValues(root *records.Row, values map[string]any, prefix string) {
	for _, attr := range req.path.outputs {
		if value, ok := values[prefix+attr]; ok {
			req.path.put(&root.RelatedValues, attr, value)
		}
	}
}

func (req displayRequest) follow(next []displayRequest, linked records.Ref, rootID string) []displayRequest {
	// A back edge can be a cycle for one root and valid for another.
	if id := linked.ID; id != "" && id != rootID && id != req.ref.ID {
		req.ref = linked
		next = append(next, req)
	}
	return next
}

type displayBatch struct {
	requests    []displayRequest
	ids, fields map[string]bool
}

// The keys come exclusively from authorized projections. A label-only
// relation carries no ID. Never derive navigation from a displayed name.
func (h displayHop) fromRow(row records.Row) (records.Ref, bool) {
	if !row.RelationAccess[h.field].CanOpen || h.discriminator != "" && row.Values[h.discriminator] != h.target {
		return records.Ref{}, false
	}
	id, ok := row.Values[h.id].(string)
	return records.Ref{Object: h.target, ID: id}, ok && id != ""
}

func (p *relatedPlan) project(t *recordTx, object string, roots []records.Row) error {
	if p == nil || len(roots) == 0 {
		return nil
	}
	var pending []displayRequest
	for i, row := range roots {
		for j := range p.paths {
			path := &p.paths[j]
			if target, ok := path.steps[0].fromRow(row); ok && target.ID != row.ID {
				pending = append(pending, displayRequest{i, path, target})
			}
		}
	}
	p.removeLinks(t, object, roots)
	return t.readDisplayRequests(roots, pending, 1, p.memo)
}

// The depth counts already traversed links. Only the next requested
// attributes are selected. Unreadable targets never enter the next step.
func (t *recordTx) readDisplayRequests(roots []records.Row, pending []displayRequest, depth int, memo displayMemo) error {
	for ; len(pending) > 0; depth++ {
		groups := map[string]*displayBatch{}
		next := pending[:0]
		for _, req := range pending {
			if len(memo) != 0 {
				if hit, ok := memo[displayLookup{req.path, req.ref.ID, depth}]; ok {
					root := &roots[req.root]
					req.copyValues(root, hit.values, req.path.prefix)
					next = req.follow(next, hit.next, root.ID)
					continue
				}
			}
			batch := groups[req.ref.Object]
			if batch == nil {
				batch = new(displayBatch)
				groups[req.ref.Object] = batch
			}
			batch.add(req, depth)
		}
		for _, target := range sortedKeys(groups) {
			for _, batch := range groups[target].split(depth) {
				selection := t.baseSelection(target)
				selection.fields = batch.fields
				noAvatar := false
				selection.includeAvatar = &noAvatar
				selection.from += " AND o.id=ANY(" + addArg(&selection.args, sortedKeys(batch.ids)) + "::text[]::uuid[])"
				rows, err := t.loadSelection(target, &selection, false)
				if err != nil {
					return err
				}
				read := make(map[string]*records.Row, len(rows))
				for i := range rows {
					read[rows[i].ID] = &rows[i]
				}
				for _, req := range batch.requests {
					row := read[req.ref.ID]
					if row == nil {
						continue
					}
					root := &roots[req.root]
					var result displayResult
					if depth < len(req.path.steps) {
						if linked, ok := req.path.steps[depth].fromRow(*row); ok {
							result.next = linked
							next = req.follow(next, linked, root.ID)
						}
					} else {
						req.copyValues(root, row.Values, "")
						result.values = root.RelatedValues
					}
					if memo != nil {
						memo[displayLookup{req.path, req.ref.ID, depth}] = result
					}
				}
			}
		}
		pending = next
	}
	return nil
}

func (req displayRequest) field(depth int) string {
	if depth < len(req.path.steps) {
		return req.path.steps[depth].field
	}
	return req.path.field
}

func (b *displayBatch) add(req displayRequest, depth int) {
	if b.ids == nil {
		b.ids = map[string]bool{}
		b.fields = map[string]bool{}
	}
	b.ids[req.ref.ID] = true
	b.fields[req.field(depth)] = true
	b.requests = append(b.requests, req)
}

// A different column per relation can otherwise load every column of every
// unrelated target before page byte accounting. Keep dense requests together
// and bound speculative work on sparse projections by grouping columns.
func (b *displayBatch) split(depth int) []*displayBatch {
	const width = 8
	if len(b.fields) <= width || len(b.fields)*len(b.ids) <= 4*len(b.requests) {
		return []*displayBatch{b}
	}
	parts := make([]*displayBatch, 0, (len(b.fields)+width-1)/width)
	byField := make(map[string]*displayBatch, len(b.fields))
	for fields := range slices.Chunk(sortedKeys(b.fields), width) {
		part := new(displayBatch)
		parts = append(parts, part)
		for _, field := range fields {
			byField[field] = part
		}
	}
	for _, req := range b.requests {
		byField[req.field(depth)].add(req, depth)
	}
	return parts
}

func (p displayPath) put(values *map[string]any, attr string, value any) {
	if *values == nil {
		*values = make(map[string]any)
	}
	(*values)[p.prefix+attr] = value
}

// A draft can cross new nodes before reaching a persisted subtree. Resolve
// private edges in the draft graph, then batch the saved targets as for a page.
func (in *ruleInputs) projectRelatedDraft(out *records.DraftProjection, keys []string) error {
	if len(keys) == 0 {
		return nil
	}
	root := in.draft.Root().Ref()
	if err := in.load([]records.Ref{root}); err != nil {
		return err
	}
	plan, err := in.t.displayPlan(root.Object, keys)
	if err != nil || plan == nil {
		return err
	}
	rows := []records.Row{{ID: root.ID}}
	pending := make([][]displayRequest, formula.DefaultMaxHops)
	for i := range plan.paths {
		err := in.projectDraftPath(root, &plan.paths[i], &rows[0], pending)
		if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
			continue
		}
		if err != nil {
			return err
		}
	}
	for i, requests := range pending {
		if err := in.t.readDisplayRequests(rows, requests, i+1, nil); err != nil {
			return err
		}
	}
	out.RelatedValues = rows[0].RelatedValues
	return nil
}

func (in *ruleInputs) projectDraftPath(ref records.Ref, path *displayPath, root *records.Row, pending [][]displayRequest) error {
	for i, hop := range path.steps {
		links, err := in.displayLinks(ref, hop.field)
		if err != nil {
			return err
		}
		if len(links) != 1 || links[0].Object != hop.target || links[0].ID == root.ID || links[0] == ref {
			return nil
		}
		ref = links[0]
		if _, tracked := in.draft.Lookup(ref); !tracked && !in.hasDraftInverse(ref, path, i+1) {
			pending[i] = append(pending[i], displayRequest{path: path, ref: ref})
			return nil
		}
		if err := in.load([]records.Ref{ref}); err != nil {
			return err
		}
	}
	_, ft, _ := in.t.cat.RecordField(ref.Object, path.field)
	if ft.Collection && !in.fieldReadable(ref, path.field) {
		return nil
	}
	for _, attr := range path.outputs {
		if !ft.Collection && !in.available(ref, path.field, attr) {
			continue
		}
		v := in.values[ref][attr]
		if ft.Collection && v == nil {
			v = []any{}
		}
		if in.t.cat.HasComputation(ref.Object, path.field) {
			value, err := in.computedAttribute(ref, path.field, attr)
			if errors.Is(err, records.ErrInvalid) {
				continue
			} // already reported in the preview
			if err != nil {
				return err
			}
			v = value
		}
		path.put(&root.RelatedValues, attr, v)
	}
	return nil
}

// Even a saved node can acquire a different next link when the draft edits
// its inverse. In that case use the same membership overlay as a calculation.
func (in *ruleInputs) hasDraftInverse(ref records.Ref, path *displayPath, depth int) bool {
	if depth >= len(path.steps) {
		return false
	}
	hop := path.steps[depth]
	b, ok := in.t.cat.RelationBinding(ref.Object, hop.field)
	if !ok || b.InverseFor(hop.target) == "" {
		return false
	}
	for _, rec := range in.draft.Records() {
		if rec.Ref().Object == hop.target {
			return true
		}
	}
	return false
}

func (in *ruleInputs) displayLinks(ref records.Ref, field string) ([]records.Ref, error) {
	if rec, ok := in.draft.Lookup(ref); !ok || !rec.IsDraft() {
		return in.links(ref, field)
	}
	if !in.linkAllowed(ref, field) {
		return nil, records.ErrForbidden
	}
	if known, ok := in.members[endpoint{ref, field}]; ok {
		return known, nil
	}
	// Do not install these links in the rule cache before loading and
	// authorizing all members. A display path may omit closed targets.
	return in.draft.LinksFrom(ref, field, nil)
}
