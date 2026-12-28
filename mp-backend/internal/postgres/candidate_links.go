package postgres

import (
	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// commonLinkTarget returns an empty identity for an unconstrained picker.
// A selected collection member without a final link cannot match any
// candidate, just like two members pointing to different identities.
func (in *ruleInputs) commonLinkTarget(ref records.Ref, path []expressions.Step) (records.Ref, bool, error) {
	refs := []records.Ref{ref}
	crossedCollection := false
	for i, step := range path {
		if err := in.loadLinks(refs, step.Link.Field); err != nil {
			return records.Ref{}, false, err
		}
		var next []records.Ref
		for _, row := range refs {
			members := in.members[endpoint{row, step.Link.Field}]
			if crossedCollection && i == len(path)-1 && len(members) == 0 {
				return records.Ref{}, false, nil
			}
			next = append(next, members...)
		}
		crossedCollection = crossedCollection || !in.t.cat.SingularLink(step.Object, step.Link.Field)
		refs = next
	}
	if len(refs) == 0 {
		return records.Ref{}, true, nil
	}
	for _, other := range refs[1:] {
		if other != refs[0] {
			return records.Ref{}, false, nil
		}
	}
	return refs[0], true, nil
}

func (c *filterCompiler) matchCandidateLinks(match *expressions.LinkMatch) (string, error) {
	graph := c.inputs.graph
	ref := graph.Root().Ref()
	in := c.tx.ruleInputs(graph)
	if err := in.load([]records.Ref{ref}); err != nil {
		return "", err
	}
	target, compatible, err := in.commonLinkTarget(ref, match.Source)
	if err != nil {
		return "", err
	}
	if !compatible {
		return "FALSE", nil
	}
	if target.ID == "" {
		return "TRUE", nil
	}
	path := pathSource{alias: "o", guard: "TRUE"}
	for _, step := range match.Candidate {
		path, err = c.join(path, step)
		if err != nil {
			return "", err
		}
	}
	return guarded(path.guard, path.alias+".id="+addArg(c.args, target.ID)+"::uuid"), nil
}

func (in *ruleInputs) matchCandidate(member, owner records.Ref, p *expressions.Predicate) (bool, error) {
	if p.LinkMatch != nil {
		target, compatible, err := in.commonLinkTarget(owner, p.LinkMatch.Source)
		if err != nil || !compatible {
			return false, err
		}
		if target.ID != "" {
			candidate, ok, err := in.commonLinkTarget(member, p.LinkMatch.Candidate)
			if err != nil || !ok || candidate != target {
				return false, err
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
