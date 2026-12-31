package postgres

import (
	"fmt"
	"slices"
	"strings"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// A picker has an owning endpoint, not just a user-provided query predicate.
// Apply its policy before counting, seeking or projecting any target rows.
// The write path still checks the final graph, including concurrent edits.
func (t *recordTx) candidateFilter(target string, q records.Query, plan *selection, placement records.TaskPlacement) (string, error) {
	if q.Source == nil {
		return "", records.ErrInvalid
	}
	owner, key := q.Source.Object, q.CandidateField
	b, ok := t.cat.RelationBinding(owner, key)
	if !ok || !slices.Contains(t.cat.RelationTargets(owner, key), target) {
		return "", records.ErrInvalid
	}
	graph, err := t.sourceGraph(q.Source)
	if err != nil {
		return "", err
	}
	root := graph.Root()
	ref := root.Ref()
	successors := !root.IsDraft() && t.taskSuccessorDelta(owner, key)
	if !records.ReadableField(t.cat, t.actor, owner, key) || !successors && !records.WritableField(t.cat, t.actor, owner, key, root.IsDraft()) {
		return "", records.ErrForbidden
	}
	mask, _, err := t.draftReadScope(graph, root)
	if err != nil {
		return "", err
	}
	d := t.decisions[owner]
	if !d.Permits("read", mask, key) || successors && !t.relationIdentityVisible(owner, key, mask) {
		return "", records.ErrForbidden
	}
	_, ft, _ := t.cat.RecordField(owner, key)
	for _, a := range ft.Attributes {
		if a.Storage == "reference" && !d.PermitsValue("read", mask, key, key+a.Suffix) {
			return "", records.ErrForbidden
		}
	}
	action := "update"
	if root.IsDraft() {
		action = "create"
	}
	for _, permission := range []string{action, relationAction(d, key)} {
		if err := t.allow(owner, permission); err != nil {
			return "", err
		}
		m, err := t.proposedScopes(graph, ref, root.IsDraft(), d, d.RequiredScopes(permission))
		if err != nil {
			return "", err
		}
		if err = t.checkFields(owner, d, permission, m, []string{key}); err != nil {
			return "", err
		}
	}
	other, err := t.oppositeWriteField(endpoint{ref, key}, records.Ref{Object: target})
	if err != nil {
		return "", err
	}
	if other != "" {
		if err := t.candidateWriteScope(target, other, plan); err != nil {
			return "", err
		}
	}
	// An inverse picker cannot take a child from another parent. The owning
	// field can explicitly move that child, subject to any unique FK.
	_, unique := t.uniqueFields[b.OwnerObject][b.OwnerField]
	if (b.OwnerCardinality == "one" || b.OwnerCardinality == "parent") && (b.Reversed || unique) {
		anchor := addArg(&plan.args, ref.ID) + "::uuid"
		fk := attr(b.OwnerField + "Id")
		if b.Reversed {
			plan.from += " AND (o." + fk + " IS NULL OR o." + fk + "=" + anchor + ")"
		} else {
			plan.from += " AND NOT EXISTS (SELECT FROM " + objectTable(owner) + " occupied WHERE " + activeKeyPredicate(owner, "occupied") + "occupied." + fk + "=o.id AND occupied.id<>" + anchor + ")"
		}
	}
	if t.ruleError != nil {
		return "", t.ruleError
	}
	if err := t.excludeOccupiedPairs(graph, key, plan); err != nil {
		return "", err
	}
	required := t.relationFilter(owner, key, target)
	inverse := t.relationFilter(target, b.InverseFor(target), owner)
	if owner == "Task" && (key == "requestedPerformers" || key == "requestedResources") {
		plan.from += " AND o.id IN (" + t.bookableResources(&plan.args, "create") + ")"
	}
	if owner == "Task" && (key == "relatedTasks" || key == "predecessors" || key == "successors") {
		plan.from += " AND o.id<>" + addArg(&plan.args, ref.ID) + "::uuid"
	}
	if (endpoint{ref, key}).symmetricTaskLink() {
		inverse = required
	}
	user, err := expressions.Parse(q.Filter, q.FilterText)
	if err != nil {
		return "", err
	}
	// Compile both trees in the same context. This keeps path aliases unique
	// and lets the configured rule and the ad hoc filter share bound inputs.
	inputs := t.newQueryInputs(graph, q.Source)
	inputs.masks[ref] = mask
	if owner == "Task" && (key == "assignee" || key == "board" && t.hasBoardOwners()) {
		if err := t.scopeTaskCandidates(plan, inputs, placement, key); err == errUnavailablePath || hiddenCollaborationTarget(err) {
			plan.from += " AND FALSE"
		} else if err != nil {
			return "", err
		}
	}
	compiler := filterCompiler{tx: t, object: target, plan: plan, args: &plan.args, joins: map[string]pathSource{}, inputs: inputs}
	var predicates []string
	if required != nil && required.LinkMatch != nil {
		stmt, err := compiler.matchCandidateLinks(required.LinkMatch)
		if err != nil {
			return "", err
		}
		predicates = append(predicates, "("+stmt+")")
	}
	if required != nil && required.Tree != nil {
		stmt, err := compiler.node(required.Tree)
		if err != nil {
			return "", err
		}
		predicates = append(predicates, "("+stmt+")")
	}
	if user != nil {
		compiler.tagNames = t.actor.KeyID != ""
		stmt, err := compiler.node(user)
		compiler.tagNames = false
		if err != nil {
			return "", err
		}
		predicates = append(predicates, "("+stmt+")")
	}
	// From the opposite endpoint the open card is the subject of the
	// predicate, and $source is the candidate row being selected.
	if inverse != nil && inverse.Tree != nil {
		compiler.inverse = inverse
		stmt, err := compiler.node(inverse.Tree)
		if err != nil {
			return "", err
		}
		predicates = append(predicates, "("+stmt+")")
	}
	if len(predicates) == 0 {
		return "TRUE", nil
	}
	return strings.Join(predicates, " AND "), nil
}

// Inverse selection writes the target's FK or edge. Match row scopes
// separately for update and relate/assign, as for an actual replacement.
func (t *recordTx) candidateWriteScope(object, field string, plan *selection) error {
	if !records.WritableField(t.cat, t.actor, object, field, false) {
		return records.ErrForbidden
	}
	d := t.decisions[object]
	for _, action := range []string{"update", relationAction(d, field)} {
		if err := t.allow(object, action); err != nil {
			return err
		}
		var masks []string
		for _, m := range []metadata.RowScopes{metadata.ScopeAll, metadata.ScopeAll | metadata.ScopeOwn, metadata.ScopeAll | metadata.ScopeGroup, metadata.AnyScope} {
			if object == "TaskList" && t.checkFields(object, d, action, m|metadata.ScopePersonalList, []string{field}) == nil {
				masks = append(masks, fmt.Sprint(m|metadata.ScopePersonalList))
			}
			if t.checkFields(object, d, action, m, []string{field}) == nil {
				masks = append(masks, fmt.Sprint(m))
			}
		}
		if len(masks) == 0 {
			return records.ErrForbidden
		}
		if len(masks) < 4 || object == "TaskList" {
			plan.from += " AND " + t.scopeMask(object, d, d.RequiredScopes(action), &plan.args, plan) + " IN (" + strings.Join(masks, ",") + ")"
		}
	}
	return nil
}

func (t *recordTx) relationFilter(object, field, target string) *expressions.Predicate {
	for _, rule := range t.dynamic[object] {
		if rule.Field == field {
			return rule.Filters[target]
		}
	}
	return nil
}

// A two-FK unique index constrains either picker. Replace stored rows
// participating in the draft with their final links, skipping the open row.
func (t *recordTx) excludeOccupiedPairs(graph *records.Graph, field string, plan *selection) error {
	ref := graph.Root().Ref()
	for _, key := range t.compositeKeys[ref.Object] {
		if len(key.Fields) != 2 || !slices.Contains(key.Fields, field) {
			continue
		}
		other := key.Fields[1-slices.Index(key.Fields, field)]
		if !t.cat.SingularLink(ref.Object, other) || !t.cat.SingularLink(ref.Object, field) {
			continue
		}
		in := t.ruleInputs(graph)
		var rows []records.Ref
		var replaced, occupied []string
		for _, row := range graph.Records() {
			if row.Ref().Object == ref.Object {
				rows = append(rows, row.Ref())
				if !row.IsDraft() {
					replaced = append(replaced, row.Ref().ID)
				}
			}
		}
		if err := in.load(rows); err != nil {
			return err
		}
		if err := in.loadLinks(rows, other); err != nil {
			return err
		}
		parents, err := in.links(ref, other)
		if err != nil {
			return err
		}
		if len(parents) == 0 {
			continue
		}
		if err := in.loadLinks(rows, field); err != nil {
			return err
		}
		for _, row := range rows {
			if row == ref || !slices.Contains(in.members[endpoint{row, other}], parents[0]) {
				continue
			}
			for _, v := range in.members[endpoint{row, field}] {
				occupied = append(occupied, v.ID)
			}
		}
		if len(occupied) > 0 {
			plan.from += " AND o.id<>ALL(" + addArg(&plan.args, occupied) + "::text[]::uuid[])"
		}
		if parent, ok := graph.Lookup(parents[0]); ok && parent.IsDraft() {
			continue
		}
		plan.from += " AND NOT EXISTS (SELECT FROM " + objectTable(ref.Object) + " used WHERE " + activeKeyPredicate(ref.Object, "used") + "used." + attr(other+"Id") + "=" + addArg(&plan.args, parents[0].ID) + "::uuid AND used." + attr(field+"Id") + "=o.id"
		if len(replaced) > 0 {
			plan.from += " AND used.id<>ALL(" + addArg(&plan.args, replaced) + "::text[]::uuid[])"
		}
		plan.from += ")"
	}
	return nil
}
