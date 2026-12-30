package expressions

import (
	"encoding/json"
	"strings"

	"mpcrm/internal/core/expressions/formula"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// LinkMatch compares identities, never display names. An empty candidate
// path denotes the candidate itself. The source may cross one collection.
type LinkMatch struct {
	Candidate, Source []Step
}

func bindCandidateFilter(c *metadata.Catalog, target, owner string, conditions []json.RawMessage) (*Predicate, error) {
	var match *LinkMatch
	var rest []json.RawMessage
	for _, raw := range conditions {
		var node struct{ Op string }
		if err := json.Unmarshal(raw, &node); err != nil {
			return nil, err
		}
		if node.Op != "matchesAllLinks" {
			rest = append(rest, raw)
			continue
		}
		var rule struct {
			Op, Field string
			Value     struct{ Source string }
		}
		decoder := json.NewDecoder(strings.NewReader(string(raw)))
		decoder.DisallowUnknownFields()
		if match != nil || decoder.Decode(&rule) != nil || rule.Op != "matchesAllLinks" {
			return nil, records.ErrInvalid
		}
		source, end, err := linkPath(c, owner, rule.Value.Source, true)
		if err != nil {
			return nil, err
		}
		match = &LinkMatch{Source: source}
		candidateType := target
		if rule.Field != "$self" {
			match.Candidate, candidateType, err = linkPath(c, target, rule.Field, false)
			if err != nil {
				return nil, err
			}
		}
		if end != candidateType {
			return nil, records.ErrInvalid
		}
	}
	p, err := BindPredicate(c, target, owner, rest)
	if err != nil || match == nil {
		return p, err
	}
	if p == nil {
		p = &Predicate{}
	}
	p.LinkMatch = match
	return p, nil
}

func linkPath(c *metadata.Catalog, object, key string, allowMany bool) ([]Step, string, error) {
	if !formula.ValidPath(key) || strings.Count(key, ".")+1 > c.MaxHops() {
		return nil, "", records.ErrInvalid
	}
	var steps []Step
	for _, field := range strings.Split(key, ".") {
		link, err := LinkAttribute(c, object, field)
		b, ok := c.RelationBinding(object, field)
		if err != nil || !ok || b.TargetObject == "" {
			return nil, "", records.ErrInvalid
		}
		if !c.SingularLink(object, field) {
			if !allowMany {
				return nil, "", records.ErrInvalid
			}
			allowMany = false
		}
		steps = append(steps, Step{Object: object, Link: link, Target: b.TargetObject})
		object = b.TargetObject
	}
	return steps, object, nil
}
