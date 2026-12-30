package postgres

import "mpcrm/internal/core/records"

// A related command can supply either end of an edge. Walk out from
// the root so that an inverse assignment enforces the same field as a
// direct one. Existing choices and standalone creations are unaffected.
func (g *recordGraph) checkRelatedCreation(in *ruleInputs) error {
	if len(g.nodes) < 2 {
		return nil
	}
	type link struct {
		field  string
		target records.Ref
	}
	edges := map[records.Ref][]link{}
	for _, node := range g.nodes {
		if node.create && node.ref != g.root && string(g.t.defs.Objects[node.ref.Object].Settings["allowCreateRelation"]) == "false" {
			return records.ErrForbidden
		}
		for key, targets := range node.data.Relations {
			b, _ := g.t.cat.RelationBinding(node.ref.Object, key)
			for _, target := range targets {
				if g.nodes[target.ID] == nil {
					continue
				}
				edges[node.ref] = append(edges[node.ref], link{key, target})
				reverse := b.InverseFor(target.Object)
				if b.Reversed {
					reverse = b.OwnerField
				}
				edges[target] = append(edges[target], link{reverse, node.ref})
			}
		}
	}
	depth := map[records.Ref]int{g.root: 0}
	queue := []records.Ref{g.root}
	for len(queue) > 0 {
		anchor := queue[0]
		queue = queue[1:]
		for _, edge := range edges[anchor] {
			if d, seen := depth[edge.target]; !seen {
				queue = append(queue, edge.target)
				depth[edge.target] = depth[anchor] + 1
			} else if d <= depth[anchor] {
				continue
			}
			if edge.field == "" || !g.isNew(edge.target) {
				continue
			}
			allowed := string(g.t.defs.Objects[anchor.Object].Fields[edge.field].Settings["allowCreateRelation"]) != "false"
			if predicate := g.t.editorRules[anchor.Object][edge.field].ToggleCreate; predicate != nil {
				if err := in.load([]records.Ref{anchor}); err != nil {
					return err
				}
				match, err := in.match(anchor, records.Ref{}, predicate)
				if err != nil {
					return err
				}
				allowed = allowed != match
			}
			if !allowed {
				return records.ErrForbidden
			}
		}
	}
	return nil
}
