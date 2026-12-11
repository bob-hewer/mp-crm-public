package postgres

import (
	"fmt"
	"slices"
	"strings"

	"mpcrm/internal/core/records"
)

// Each bit denotes a predicate satisfied by THIS row. Keep fields paired with
// their role's predicate; independently unioning scopes and fields leaks values.
type rowScopes int

const (
	scopeAll rowScopes = 1 << iota
	scopeOwn
	scopeGroup
	anyScope = scopeAll | scopeOwn | scopeGroup
)

func scopeBit(scope string) rowScopes {
	switch scope {
	case "all":
		return scopeAll
	case "own":
		return scopeOwn
	case "group":
		return scopeGroup
	}
	return 0
}

func (d recordACLDecision) permits(action string, matched rowScopes, field string) bool {
	return d.permitsValue(action, matched, field, "")
}
func (d recordACLDecision) permitsValue(action string, matched rowScopes, field, attribute string) bool {
	if d.Admin {
		return true
	}
	for _, g := range d.Grants {
		if g.Action != action || matched&scopeBit(g.Scope) == 0 {
			continue
		}
		if field == "" {
			return true
		}
		allowed, explicit := g.FieldAccess[field]
		if !explicit {
			allowed = g.Fields == nil || slices.Contains(g.Fields, field)
		}
		if !allowed {
			continue
		}
		if v, set := g.AttributeAccess[attribute]; attribute != "" && set && !v {
			continue
		}
		return true
	}
	return false
}
func (d recordACLDecision) scopes(action string) rowScopes {
	if d.Admin {
		return scopeAll
	}
	var scopes rowScopes
	for _, grant := range d.Grants {
		if grant.Action == action {
			scopes |= scopeBit(grant.Scope)
		}
	}
	return scopes
}
func addArg(args *[]any, value any) string {
	*args = append(*args, value)
	return fmt.Sprintf("$%d", len(*args))
}

// Build predicates only from the published relation binding. Values are bound
// parameters. Group membership is resolved once per object in this transaction.
func (t *recordTx) scopeExpr(object string, d recordACLDecision, action string, args *[]any) string {
	scopes := d.scopes(action)
	parts := []string{"1"}
	if scopes&scopeOwn != 0 {
		b, ok := t.cat.RelationBinding(object, d.OwnerField)
		if ok && !b.Reversed && b.TargetObject == "User" && b.OwnerCardinality == "one" {
			parts = append(parts, "CASE WHEN o."+attr(b.OwnerField+"Id")+"="+addArg(args, t.actor.SubjectID)+"::uuid THEN 2 ELSE 0 END")
		}
	}
	if scopes&scopeGroup != 0 && len(d.Groups) > 0 {
		b, ok := t.cat.RelationBinding(object, d.GroupField)
		if ok && !b.Reversed && b.TargetObject == "Group" {
			var condition string
			switch b.OwnerCardinality {
			case "one":
				condition = "o." + attr(b.OwnerField+"Id") + " IN (SELECT unnest(" + addArg(args, d.Groups) + "::text[])::uuid)"
			case "many":
				condition = "EXISTS(SELECT FROM " + edgeTable(object, b.OwnerField) + " gm WHERE gm.source_id=o.id AND gm.target_id IN (SELECT unnest(" + addArg(args, d.Groups) + "::text[])::uuid))"
			}
			if condition != "" {
				parts = append(parts, "CASE WHEN "+condition+" THEN 4 ELSE 0 END")
			}
		}
	}
	return "(" + strings.Join(parts, " + ") + ")"
}
func (t *recordTx) scopeFilter(object string, d recordACLDecision, action string, args *[]any) string {
	if d.scopes(action)&scopeAll != 0 {
		return "TRUE"
	}
	return fmt.Sprintf("(%s & %d) <> 0", t.scopeExpr(object, d, action, args), d.scopes(action))
}
func (t *recordTx) checkAccess(ref records.Ref, action string, fields []string) error {
	if err := t.allow(ref.Object, action); err != nil {
		return err
	}
	d := t.decisions[ref.Object]
	if d.Admin {
		return nil
	}
	matched := scopeAll
	if d.scopes(action)&(scopeOwn|scopeGroup) != 0 {
		args := []any{ref.ID}
		expr := t.scopeExpr(ref.Object, d, action, &args)
		if err := t.QueryRow(t.ctx, "SELECT "+expr+" FROM "+objectTable(ref.Object)+" o WHERE o.id=$1", args...).Scan(&matched); err != nil {
			return err
		}
	}
	if !d.permits(action, matched, "") {
		return records.ErrNotFound
	}
	return t.checkFields(ref.Object, d, action, matched, fields)
}
func (t *recordTx) checkFields(object string, d recordACLDecision, action string, matched rowScopes, fields []string) error {
	if d.Admin {
		return nil
	}
	for _, f := range fields {
		if !d.permits(action, matched, f) {
			return records.ErrForbidden
		}
		if action == "read" {
			continue
		}
		// Compound writes replace every stored role, including identities of relation items.
		_, ft, exists := t.cat.RecordField(object, f)
		if !exists {
			return records.ErrInvalid
		}
		for _, a := range ft.Attributes {
			if a.Storage != "derived" && !d.permitsValue(action, matched, f, f+a.Suffix) {
				return records.ErrForbidden
			}
		}
	}
	return nil
}
func (t *recordTx) writtenFields(object string, data records.Input) []string {
	fields := map[string]bool{}
	for k := range data.Relations {
		fields[k] = true
	}
	for _, a := range t.cat.Attributes(object) {
		_, byAttr := data.Columns[a.Key]
		_, byField := data.Columns[a.Field]
		if byAttr || byField {
			fields[a.Field] = true
		}
	}
	return sortedKeys(fields)
}

// A relationship reveals the target's existence even when no title is emitted.
func (t *recordTx) readableTarget(ref records.Ref) error {
	if err := t.checkAccess(ref, "read", nil); err != nil {
		return err
	}
	return t.requireActive(ref)
}

// A configured ownership relation is an assignment. The normal create/update
// checks on the object, row and attributes still apply to every relation.
func (t *recordTx) checkRelationMutation(ep endpoint) error {
	d, err := t.decision(ep.anchor.Object)
	if err != nil {
		return err
	}
	action := "relate"
	if ep.field == d.OwnerField || ep.field == d.GroupField {
		action = "assign"
	}
	return t.checkAccess(ep.anchor, action, []string{ep.field})
}

// A retained member of an inverse assignment is still explicitly submitted.
// Validate it even when no physical UPDATE or edge insertion will be emitted.
func (t *recordTx) checkRetainedInverse(anchor endpoint, target records.Ref) error {
	b, _ := t.cat.RelationBinding(anchor.anchor.Object, anchor.field)
	if !b.Reversed {
		return nil
	}
	if !records.WritableField(t.cat, t.actor, target.Object, b.OwnerField, false) {
		return records.ErrForbidden
	}
	if err := t.checkAccess(target, "update", []string{b.OwnerField}); err != nil {
		return err
	}
	return t.checkRelationMutation(endpoint{target, b.OwnerField})
}

// A retained or absent inverse delta may coexist with a change to its
// physical owner's ownership fields. Verify that endpoint in its final scope.
func (g *recordGraph) checkFinalInverse(anchor endpoint, target records.Ref) error {
	if !g.changed[target] {
		return nil
	}
	b, _ := g.t.cat.RelationBinding(anchor.anchor.Object, anchor.field)
	if !b.Reversed {
		return nil
	}
	if !g.isNew(target) {
		return g.t.checkRetainedInverse(anchor, target)
	}
	if !records.WritableField(g.t.cat, g.t.actor, target.Object, b.OwnerField, true) {
		return records.ErrForbidden
	}
	if err := g.t.checkAccess(target, "create", []string{b.OwnerField}); err != nil {
		return err
	}
	return g.t.checkRelationMutation(endpoint{target, b.OwnerField})
}

// Check the submitted logical endpoint and the physical owner of an inverse
// write. A submitted empty/no-op replacement needs the same authorization.
func (g *recordGraph) checkRelationMutations(before bool) error {
	endpoints := map[endpoint]bool{}
	for ep := range g.scopes {
		endpoints[ep] = true
	}
	for ep := range g.single {
		endpoints[ep] = true
	}
	for e := range g.edges {
		endpoints[e.owner] = true
	}
	for ep := range endpoints {
		if before && g.isNew(ep.anchor) {
			continue
		}
		if err := g.t.checkRelationMutation(ep); err != nil {
			return err
		}
	}
	return nil
}

// Ownership may itself be edited from a reverse endpoint. Check the completed
// graph as well as the original rows before committing, including related drafts.
func (g *recordGraph) authorizeResult() error {
	for _, node := range g.nodes {
		action := "update"
		if node.create {
			action = "create"
		}
		if err := g.t.checkAccess(node.ref, action, g.t.writtenFields(node.ref.Object, node.data)); err != nil {
			return err
		}
	}
	endpoints := make(map[endpoint]bool)
	for ep := range g.single {
		endpoints[ep] = true
	}
	for e := range g.edges {
		endpoints[e.owner] = true
	}
	invalidate := false
	changedMembership := false
	for ep := range endpoints {
		action := "update"
		if g.isNew(ep.anchor) {
			action = "create"
		}
		if err := g.t.checkAccess(ep.anchor, action, []string{ep.field}); err != nil {
			return err
		}
		d := g.t.decisions[ep.anchor.Object]
		membership := ep.anchor.Object == "Role" && ep.field == "users" || ep.anchor.Object == "Group" && (ep.field == "users" || ep.field == "roles")
		changedMembership = changedMembership || membership
		if membership || !g.isNew(ep.anchor) && (ep.field == d.OwnerField || ep.field == d.GroupField) {
			invalidate = true
		}
	}
	for ep, refs := range g.scopes {
		for _, ref := range refs {
			if g.isNew(ref) {
				if err := g.t.checkAccess(ref, "read", nil); err != nil {
					return err
				}
			}
		}
		// A change applied through an inverse endpoint can also move the anchor
		// itself out of its authorized update scope.
		if !g.isNew(ep.anchor) {
			if err := g.t.checkAccess(ep.anchor, "update", []string{ep.field}); err != nil {
				return err
			}
		}
	}
	if changedMembership {
		// Project the response using the memberships just written.
		g.t.membership = nil
		clear(g.t.decisions)
		clear(g.t.permissions)
	}
	if invalidate {
		return bumpRecordACLRevision(g.t.ctx, g.t.Tx)
	}
	return nil
}
