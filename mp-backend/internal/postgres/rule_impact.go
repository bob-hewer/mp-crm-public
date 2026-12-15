package postgres

import (
	"slices"
	"strings"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// Track the logical fields written by this command, including both ends
// of membership edits. The address identifies the submitted side. Lifecycle
// operations can change membership without any submitted attribute.
func (g *recordGraph) touchRuleInput(ep, address endpoint) {
	if len(g.t.dynamic) == 0 {
		return
	}
	if g.ruleEdits == nil {
		g.ruleEdits = map[endpoint][]endpoint{}
	}
	// A batch can remove multiple items from one required collection.
	// Keep each submitted side even though the rule runs once on the owner.
	addresses := g.ruleEdits[ep]
	if len(addresses) == 0 || addresses[len(addresses)-1] != address {
		g.ruleEdits[ep] = append(addresses, address)
	}
}

type ruleImpact struct {
	touched bool
	causes  []records.IssueCause
}

func (impact *ruleImpact) add(in *ruleInputs, g *recordGraph, ep endpoint) {
	if g == nil {
		return
	}
	for _, address := range g.ruleEdits[ep] {
		impact.touched = true
		ref := address.anchor
		node := g.nodes[ref.ID]
		if node == nil || !in.fieldReadable(ref, address.field) {
			continue
		}
		action := "update"
		if node.create {
			action = "create"
		}
		cause := records.IssueCause{Object: ref.Object, ID: ref.ID, Field: address.field, Action: action}
		if !slices.Contains(impact.causes, cause) {
			impact.causes = append(impact.causes, cause)
		}
	}
}

// An inverse endpoint can have a rule while the submitted side has none.
// Load just the missing source scopes in batches, without projecting those
// records or granting any additional access to the caller.
func (in *ruleInputs) loadCauseScopes(g *recordGraph) error {
	if g == nil || in.draft != nil {
		return nil
	}
	pending := map[string][]string{}
	for _, node := range g.nodes {
		if _, ok := in.masks[node.ref]; !ok {
			pending[node.ref.Object] = append(pending[node.ref.Object], node.ref.ID)
		}
	}
	for object, ids := range pending {
		masks, err := in.t.readableTrackedRows(object, ids)
		if err != nil {
			return err
		}
		for id, mask := range masks {
			in.masks[records.Ref{Object: object, ID: id}] = mask
		}
	}
	return nil
}

// Follow the bound paths on the final graph. Matching only by object and
// field would let an edit to a different customer trigger this order's rule.
// Evaluating every branch also handles transitions between two matching
// stages, even when the truth value of the condition stays the same.
func (in *ruleInputs) impact(g *recordGraph, ref records.Ref, rule expressions.FieldRules, p *expressions.Predicate) (ruleImpact, error) {
	var impact ruleImpact
	if g == nil || p == nil || len(g.ruleEdits) == 0 {
		return impact, nil
	}
	visited := map[endpoint]bool{}
	var walk func(records.Ref, metadata.FieldPath, bool) error
	walk = func(r records.Ref, path metadata.FieldPath, linksOnly bool) error {
		a := path.Attribute
		next := path.Projection
		target := path.Target
		if len(path.Steps) > 0 {
			step := path.Steps[0]
			a = step.Link
			target = step.Target
			path.Steps = path.Steps[1:]
			next = &path
		}
		ep := endpoint{r, a.Field}
		if a.Storage == "reference" {
			impact.add(in, g, ep)
			if next == nil || !g.hasPathEdits(r, *next) {
				return nil
			}
			members, err := in.links(r, a.Field)
			if err != nil {
				return err
			}
			for _, member := range members {
				if target != "" && member.Object != target {
					continue
				}
				if err = walk(member, *next, linksOnly); err != nil {
					return err
				}
			}
			return nil
		}
		if linksOnly {
			return nil
		}
		if !in.t.cat.HasComputation(r.Object, a.Field) {
			impact.add(in, g, ep)
			return nil
		}
		if visited[ep] {
			return nil
		}
		visited[ep] = true
		calc, ok := in.t.cat.Computation(r.Object, a.Field)
		if !ok {
			return nil
		}
		for _, dep := range calc.Program.Dependencies {
			input, err := in.t.cat.CalculationPath(r.Object, dep)
			if err != nil {
				return err
			}
			if err = walk(r, input, calc.Mode != "sync"); err != nil {
				return err
			}
		}
		return nil
	}
	for _, key := range sortedKeys(p.Inputs) {
		path := p.Inputs[key]
		if rule.RelatedObject != "" && p == rule.Invalid && !strings.HasPrefix(key, "$source.") {
			impact.add(in, g, endpoint{ref, rule.Field})
			if !g.hasPathEdits(ref, path) {
				continue
			}
			members, err := in.links(ref, rule.Field)
			if err != nil {
				return impact, err
			}
			for _, member := range members {
				if member.Object == rule.RelatedObject {
					if err = walk(member, path, false); err != nil {
						return impact, err
					}
				}
			}
			continue
		}
		if err := walk(ref, path, false); err != nil {
			return impact, err
		}
	}
	return impact, nil
}

// Do not fetch a related record when no submitted edit can reach the
// remaining path. A calculation can depend on yet another record, so keep
// walking in that case. The walk above checks the exact row identity.
func (g *recordGraph) hasPathEdits(ref records.Ref, path metadata.FieldPath) bool {
	for ep := range g.ruleEdits {
		if ep.anchor == ref {
			continue
		}
		if g.t.cat.HasComputation(path.Object, path.Attribute.Field) || path.Object == ep.anchor.Object && path.Attribute.Field == ep.field {
			return true
		}
		for _, step := range path.Steps {
			if step.Object == ep.anchor.Object && step.Link.Field == ep.field {
				return true
			}
		}
	}
	return path.Projection != nil && g.hasPathEdits(ref, *path.Projection)
}
