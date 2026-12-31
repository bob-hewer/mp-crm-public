package postgres

import (
	"fmt"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// Each endpoint has its own field-level grant and list of readable source rows.
// Share target labels only inside this selection, before per-attribute projection.
type pageLink struct {
	field   string
	binding metadata.RelationBinding
	anchors []string
	members map[string][]records.Ref
}

type linkLabel struct {
	display  records.RelationLabel
	readable bool
}

func (t *recordTx) pageLinks(object string, plan *selection, scanned []recordPageRow, fields []string, attrs map[string][]metadata.Attribute, access *pageReadAccess) (map[string]map[string][]records.Item, error) {
	var links []pageLink
	for index, field := range fields {
		b, ok := t.cat.RelationBinding(object, field)
		if !ok {
			continue
		}
		anchors := make([]string, 0, len(scanned))
		for i := range scanned {
			r := &scanned[i]
			if access[r.scopes].field(index, field) {
				anchors = append(anchors, r.row.ID)
			}
		}
		if len(anchors) > 0 {
			links = append(links, pageLink{field: field, binding: b, anchors: anchors})
		}
	}
	if len(links) == 0 {
		return nil, nil
	}
	// Bound the number of UNION branches, even for an entire wide object.
	for batch := range slices.Chunk(links, 32) {
		if err := t.loadPageMembers(batch); err != nil {
			return nil, err
		}
	}
	grouped := map[string]map[string]bool{}
	for _, link := range links {
		for _, id := range link.anchors {
			if c := t.history[id]; c != nil && c.projecting && !taskFolderInverse(link.binding) {
				if _, tracked := c.After.Links[link.field]; tracked {
					// A non-nil empty slice records removal of the final member.
					c.After.Links[link.field] = append([]records.Ref{}, link.members[id]...)
				}
			}
		}
		targets := t.defs.Objects[object].Relations[link.field].Targets
		for _, refs := range link.members {
			for _, r := range refs {
				if !slices.Contains(targets, r.Object) {
					return nil, fmt.Errorf("stored relation target does not match %s.%s", object, link.field)
				}
				if grouped[r.Object] == nil {
					grouped[r.Object] = map[string]bool{}
				}
				grouped[r.Object][r.ID] = true
			}
		}
	}
	labels, err := t.readLinkLabels(grouped, plan)
	if err != nil {
		return nil, err
	}
	out := make(map[string]map[string][]records.Item, len(links))
	for _, link := range links {
		items, err := linkItems(link.members, labels, attrs[link.field])
		if err != nil {
			return nil, err
		}
		out[link.field] = items
	}
	return out, nil
}

// Collect FK, edge and inverse references in one round trip. Each branch
// uses its own authorized IDs. Resolve target type and lifecycle only once
// and preserve the ordinary per-anchor ordering for every field.
func (t *recordTx) loadPageMembers(links []pageLink) error {
	if len(links) == 1 && !taskFolderInverse(links[0].binding) {
		var err error
		links[0].members, err = t.membersByAnchor(links[0].anchors, links[0].binding)
		return err
	}
	var args []any
	parts := make([]string, len(links))
	for i, link := range links {
		table, key, value := t.projectedRelationStorage(link.binding, &args)
		ids := addArg(&args, link.anchors)
		parts[i] = fmt.Sprintf("SELECT %d AS slot,e.%s AS anchor,e.%s AS member,%s AS position FROM %s e WHERE e.%s = ANY(%s::text[]::uuid[])", i, key, value, relationPosition(link.binding, "e"), table, key, ids)
		links[i].members = make(map[string][]records.Ref, len(link.anchors))
	}
	stmt := "SELECT e.anchor::text,i.object_key,i.id::text,e.slot FROM (" + strings.Join(parts, " UNION ALL ") + ") e" + activeMemberJoin("e.member") + " ORDER BY e.slot,e.anchor,e.position NULLS FIRST,i.object_key,i.id"
	rows, err := t.Query(t.ctx, stmt, args...)
	if err != nil {
		return err
	}
	var anchor string
	var target records.Ref
	var slot int
	_, err = pgx.ForEachRow(rows, []any{&anchor, &target.Object, &target.ID, &slot}, func() error {
		members := links[slot].members
		members[anchor] = append(members[anchor], target)
		return nil
	})
	return err
}
