package postgres

import (
	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// Traverse once per hop, including submitted inverse links and unsaved
// parents. Missing selections impose no constraint on the opposite picker.
func (in *ruleInputs) linkTargets(ref records.Ref, path []expressions.Step) ([]records.Ref, error) {
	refs := []records.Ref{ref}
	for _, step := range path {
		if err := in.loadLinks(refs, step.Link.Field); err != nil {
			return nil, err
		}
		var next []records.Ref
		for _, row := range refs {
			next = append(next, in.members[endpoint{row, step.Link.Field}]...)
		}
		refs = next
	}
	return refs, nil
}

func (c *filterCompiler) matchCandidateLinks(match *expressions.LinkMatch) (string, error) {
	graph := c.inputs.graph
	ref := graph.Root().Ref()
	in := c.tx.ruleInputs(graph)
	if err := in.load([]records.Ref{ref}); err != nil {
		return "", err
	}
	refs, err := in.linkTargets(ref, match.Source)
	if err != nil {
		return "", err
	}
	if len(refs) == 0 {
		return "TRUE", nil
	}
	for _, other := range refs[1:] {
		if other != refs[0] {
			return "FALSE", nil
		}
	}
	path := pathSource{alias: "o", guard: "TRUE"}
	for _, step := range match.Candidate {
		path, err = c.join(path, step)
		if err != nil {
			return "", err
		}
	}
	return guarded(path.guard, path.alias+".id="+addArg(c.args, refs[0].ID)+"::uuid"), nil
}

func (in *ruleInputs) matchCandidate(member, owner records.Ref, p *expressions.Predicate) (bool, error) {
	if p.LinkMatch != nil {
		refs, err := in.linkTargets(owner, p.LinkMatch.Source)
		if err != nil {
			return false, err
		}
		if len(refs) > 0 {
			targets, err := in.linkTargets(member, p.LinkMatch.Candidate)
			if err != nil {
				return false, err
			}
			for _, ref := range refs {
				if len(targets) != 1 || targets[0] != ref {
					return false, nil
				}
			}
		}
	}
	if p.Tree == nil {
		return true, nil
	}
	return in.match(member, owner, p)
}

// Trace changed identities back to affected pickers before applying the
// command. A newly assigned prefix is itself an edit, so the old graph is
// sufficient for discovery. Validation always reads the final graph.
func (g *recordGraph) affectedPickers() (map[endpoint]expressions.FieldRules, error) {
	affected := map[endpoint]expressions.FieldRules{}
	for object, rules := range g.t.dynamic {
		for _, rule := range rules {
			for target, p := range rule.Filters {
				if p.LinkMatch == nil {
					continue
				}
				prefix := expressions.Step{Object: object, Link: metadata.Attribute{Field: rule.Field}, Target: target}
				candidate := append([]expressions.Step{prefix}, p.LinkMatch.Candidate...)
				for _, path := range [][]expressions.Step{p.LinkMatch.Source, candidate} {
					if err := g.collectAffected(path, object, rule, affected); err != nil {
						return nil, err
					}
				}
			}
		}
	}
	return affected, nil
}

func (g *recordGraph) collectAffected(path []expressions.Step, object string, rule expressions.FieldRules, affected map[endpoint]expressions.FieldRules) error {
	for i, step := range path {
		var ids []string
		for ep := range g.ruleEdits {
			if ep.anchor.Object == step.Object && ep.field == step.Link.Field {
				ids = append(ids, ep.anchor.ID)
			}
		}
		for j := i - 1; j >= 0 && len(ids) > 0; j-- {
			before := path[j]
			binding, _ := g.t.cat.RelationBinding(before.Object, before.Link.Field)
			binding.Reversed = !binding.Reversed
			grouped, err := g.t.readMembers(ids, binding, nil, maxRuleLinks+1)
			if err != nil {
				return err
			}
			ids = nil
			for _, refs := range grouped {
				for _, ref := range refs {
					ids = append(ids, ref.ID)
				}
			}
			if len(ids) > maxRuleLinks {
				return errRuleLinkLimit
			}
		}
		for _, id := range ids {
			affected[endpoint{records.Ref{Object: object, ID: id}, rule.Field}] = rule
		}
	}
	return nil
}

// Recompute retained selection issues on every draft read, including after
// reopening the form. A correction needs no separate error-clearing command.
func (in *ruleInputs) projectLinkIssues(ref records.Ref, out *records.DraftProjection) error {
	for _, rule := range in.t.dynamic[ref.Object] {
		for target, predicate := range rule.Filters {
			if predicate.LinkMatch == nil || !in.linkAllowed(ref, rule.Field) {
				continue
			}
			members, err := in.links(ref, rule.Field)
			if err != nil {
				return err
			}
			for _, member := range members {
				if member.Object != target {
					continue
				}
				match, err := in.matchCandidate(member, ref, &expressions.Predicate{LinkMatch: predicate.LinkMatch})
				if err != nil {
					return err
				}
				if !match {
					out.Issues = append(out.Issues, records.FieldError{Object: ref.Object, ID: ref.ID, Field: rule.Field, Code: "relation_filtered"})
					break
				}
			}
		}
	}
	return nil
}
