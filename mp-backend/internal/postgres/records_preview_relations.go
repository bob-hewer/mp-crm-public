package postgres

import (
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
)

func (g *recordGraph) previewRelations(graph *records.Graph, scopes map[records.Ref]metadata.RowScopes, chosen map[records.Ref]map[string]bool) error {
	if err := g.prepare(false); err != nil {
		return err
	}
	plan, err := g.planRelations()
	if err != nil {
		return err
	}
	if err := g.previewUniqueFKs(plan); err != nil {
		return err
	}

	if err := g.previewCompositeKeys(plan, chosen); err != nil {
		return err
	}

	// Project the same physical FK and edge changes that Save would write.
	// An outgoing assignment can remove a member from an inverse endpoint
	// that was never submitted. Check that endpoint against its projected set.
	additions := map[endpoint][]records.Ref{}
	for _, ep := range sortedEndpoints(g.single) {
		if target := g.single[ep]; target.ID != "" {
			g.addProjectedLink(additions, ep, target)
		}
	}
	for pair, add := range g.edges {
		if add {
			g.addProjectedLink(additions, pair.owner, pair.target)
		}
	}
	project := func(ep endpoint) ([]records.Ref, error) {
		baseline, err := g.baseline(ep)
		if err != nil {
			return nil, err
		}
		b, _ := g.t.cat.RelationBinding(ep.anchor.Object, ep.field)
		final := make([]records.Ref, 0, len(baseline)+len(additions[ep]))
		seen := map[records.Ref]bool{}
		for _, ref := range baseline {
			if g.retained(b, ep.anchor, ref) {
				final = append(final, ref)
				seen[ref] = true
			}
		}
		for _, ref := range additions[ep] {
			if !seen[ref] {
				final = append(final, ref)
			}
		}
		return final, nil
	}
	if err := g.verifyReplacements(project); err != nil {
		return err
	}
	canAddress := func(ep endpoint) (bool, error) {
		d, err := g.t.decision(ep.anchor.Object)
		if err != nil {
			return false, err
		}
		if !g.isNew(ep.anchor) {
			visible, err := g.t.canAddressRelation(ep)
			if err != nil || !visible {
				return visible, err
			}
		}
		mask, tracked := scopes[ep.anchor]
		if !tracked {
			mask, err = g.t.proposedScopes(graph, ep.anchor, false, d, d.RequiredScopes("read"))
			if err != nil {
				return false, err
			}
		}
		return d.Permits("read", mask, "") && g.t.relationIdentityVisible(ep.anchor.Object, ep.field, mask), nil
	}
	return g.t.checkRequiredRelations(plan.touched, project, canAddress)
}

func (g *recordGraph) addProjectedLink(additions map[endpoint][]records.Ref, owner endpoint, target records.Ref) {
	additions[owner] = append(additions[owner], target)
	b, _ := g.t.cat.RelationBinding(owner.anchor.Object, owner.field)
	if b.InverseField != "" {
		inverse := endpoint{target, b.InverseField}
		additions[inverse] = append(additions[inverse], owner.anchor)
	}
}

// A unique FK can also be occupied by an untouched or deleted owner. Check
// the SQL keys using the final owner assignments, including explicit releases.
func (g *recordGraph) previewUniqueFKs(plan relationPlan) error {
	type key struct{ object, field string }
	type uniqueEdits struct {
		values   []map[string]any
		released []string
	}
	groups := map[key]*uniqueEdits{}
	endpoints := sortedEndpoints(g.single)
	for _, ep := range endpoints {
		if _, unique := schema.UniqueFieldConstraint(g.t.cat, ep.anchor.Object, ep.field); !unique {
			continue
		}
		k := key{ep.anchor.Object, ep.field}
		group := groups[k]
		if group == nil {
			group = &uniqueEdits{}
			groups[k] = group
		}
		if !g.isNew(ep.anchor) {
			group.released = append(group.released, ep.anchor.ID)
		}
		if next := g.single[ep]; next.ID != "" {
			group.values = append(group.values, map[string]any{"id": ep.anchor.ID, schema.AttributeColumn(ep.field + "Id"): next.ID})
		}
	}
	for _, ep := range endpoints {
		group := groups[key{ep.anchor.Object, ep.field}]
		if group == nil || g.single[ep].ID == "" {
			continue
		}
		conflict, err := g.t.previewKeyOccupied(ep.anchor, []string{ep.field + "Id"}, group.values, group.released)
		if err != nil {
			return err
		}
		if conflict {
			return fieldIssue(plan.submitted[ep], "relation_occupied")
		}
	}
	return nil
}
