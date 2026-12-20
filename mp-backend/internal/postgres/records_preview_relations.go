package postgres

import (
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

func (g *recordGraph) previewRelations(graph *records.Graph, scopes map[records.Ref]metadata.RowScopes, chosen map[records.Ref]map[string]bool, complete bool) error {
	edits := graph.MembershipEdits()
	if err := g.prepare(complete, edits...); err != nil {
		return err
	}
	plan, err := g.planRelations(edits...)
	if err != nil {
		return err
	}
	if err := g.previewUnique(plan, chosen); err != nil {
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
	if key := b.InverseFor(target.Object); key != "" {
		inverse := endpoint{target, key}
		additions[inverse] = append(additions[inverse], owner.anchor)
	}
}
