package postgres

import (
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

func addArg(args *[]any, value any) string {
	*args = append(*args, value)
	return fmt.Sprintf("$%d", len(*args))
}

// Build predicates only from the published relation binding. Values are bound
// parameters. Group membership is resolved once per object in this transaction.
func (t *recordTx) scopeExpr(object string, d metadata.RecordAccess, scopes metadata.RowScopes, args *[]any) string {
	return t.scopeMask(object, d, scopes, args, nil)
}

// A SELECT can use the same row decision in the projection, filter, count,
// sort and seek predicates. Bind one group source in that SELECT. Standalone
// predicates (e.g. an UPDATE condition) use a correlated existence check.
func (t *recordTx) scopeMask(object string, d metadata.RecordAccess, scopes metadata.RowScopes, args *[]any, source *selection) string {
	parts := []string{fmt.Sprint(metadata.ScopeAll)}
	if scopes&metadata.ScopeOwn != 0 {
		subject := addArg(args, t.actor.SubjectID) + "::uuid"
		owner := "o." + attr("createdById") + "=" + subject
		if field := d.AssigneeField(); field != "" {
			owner += " OR o." + attr(field+"Id") + "=" + subject
		}
		parts = append(parts, fmt.Sprintf("CASE WHEN %s THEN %d ELSE 0 END", owner, metadata.ScopeOwn))
	}
	if scopes&metadata.ScopeGroup != 0 && len(d.Groups) > 0 {
		condition := t.groupPredicate(object, d, args, source)
		if condition != "" {
			parts = append(parts, fmt.Sprintf("CASE WHEN %s THEN %d ELSE 0 END", condition, metadata.ScopeGroup))
		}
	}

	if object == "TaskList" {
		personal := "o." + attr("private") + " IS TRUE AND " + t.taskListOwner("o")
		subject := addArg(args, t.actor.SubjectID) + "::uuid"
		guest := personal + " IS DISTINCT FROM " + subject
		if scopes&metadata.ScopePersonalList != 0 {
			parts = append(parts, fmt.Sprintf("CASE WHEN %s = %s THEN %d ELSE 0 END", personal, subject, metadata.ScopePersonalList))
		}
		parts = append(parts, fmt.Sprintf("CASE WHEN %s THEN %d ELSE 0 END", guest, metadata.ScopeListGuest))
	}
	expr := "(" + strings.Join(parts, " + ") + ")"
	if reservationObject(object) {
		return "(CASE WHEN " + t.bookingRestricted(object, args) + " THEN 0 ELSE " + expr + " END)"
	}
	if taskPrivateObject(object) {
		return "(CASE WHEN " + t.taskVisibility(object, d, args) + " THEN " + expr + " ELSE 0 END)"
	}
	return expr
}

func (t *recordTx) groupPredicate(object string, d metadata.RecordAccess, args *[]any, source *selection) string {
	const matched = "row_group.member_id IS NOT NULL"
	if source != nil && source.groupJoined {
		return matched
	}
	b, ok := t.cat.RelationBinding(object, d.GroupField)
	if !ok || b.TargetObject != "Group" {
		return ""
	}
	var key, members string
	switch {
	case b.OwnerCardinality == "one" && !b.Reversed:
		key = "o." + attr(b.OwnerField+"Id")
		groups := "unnest(" + addArg(args, d.Groups) + "::text[])::uuid"
		if source == nil {
			return key + " IN (SELECT " + groups + ")"
		}
		members = "SELECT DISTINCT " + groups + " AS member_id"
	case b.OwnerCardinality == "many":
		anchor, group := "source_id", "target_id"
		if b.Reversed {
			anchor, group = group, anchor
		}
		key = "o.id"
		edges := " FROM " + edgeTable(b.OwnerObject, b.OwnerField) + " gm WHERE gm." + group + " IN (SELECT unnest(" + addArg(args, d.Groups) + "::text[])::uuid)"
		if source == nil {
			return "EXISTS(SELECT" + edges + " AND gm." + anchor + "=o.id)"
		}
		// A record shared with two of the actor's groups must count only once.
		members = "SELECT DISTINCT gm." + anchor + " AS member_id" + edges
	default:
		return ""
	}
	source.tables += " LEFT JOIN (" + members + ") row_group ON row_group.member_id=" + key
	source.groupJoined = true
	return matched
}

func (t *recordTx) scopeFilter(object string, d metadata.RecordAccess, action string, args *[]any) string {
	return t.sourceFilter(object, d, action, args, nil)
}

func (t *recordTx) sourceFilter(object string, d metadata.RecordAccess, action string, args *[]any, source *selection) string {
	if d.Scopes(action)&metadata.ScopeAll != 0 && !taskPrivateObject(object) && !reservationObject(object) {
		return "TRUE"
	}
	mask := t.scopeMask(object, d, d.Scopes(action), args, source)
	if object == "TaskList" && action != "read" && action != "read_feed" {
		// Lifecycle commands filter the selection in SQL without a per-row
		// Permits call. A guest must never delete or restore the owner's list.
		return fmt.Sprintf("(%s & %d) <> 0 AND (%s & %d) = 0", mask, d.Scopes(action), mask, metadata.ScopeListGuest)
	}
	return fmt.Sprintf("(%s & %d) <> 0", mask, d.Scopes(action))
}

// Cache row masks only for the current phase of a graph mutation. Every
// endpoint still checks its own action, field and attribute grants. The
// post-write phase reloads these masks because ownership may have changed.
type relationScopes map[records.Ref]metadata.RowScopes

func (g *recordGraph) loadRelationScopes(refs map[records.Ref]bool, before bool) error {
	g.relationScopes = nil
	if len(refs) < 2 {
		return nil
	}
	byObject := map[string][]string{}
	for ref := range refs {
		if before && g.isNew(ref) {
			continue
		}
		byObject[ref.Object] = append(byObject[ref.Object], ref.ID)
	}
	t := g.t
	for object, ids := range byObject {
		if len(ids) < 2 {
			continue
		}
		d, err := t.decision(object)
		if err != nil {
			return err
		}
		needed := d.RequiredScopes("update") | d.RequiredScopes("assign") | d.RequiredScopes("relate") | d.RequiredScopes("create")
		if !taskPrivateObject(object) && !reservationObject(object) && needed&(metadata.ScopeOwn|metadata.ScopeGroup) == 0 {
			continue
		}
		args := []any{ids}
		mask := t.scopeExpr(object, d, needed, &args)
		rows, err := t.Query(t.ctx, "SELECT o.id::text,"+mask+" FROM "+objectTable(object)+" o WHERE o.id=ANY($1::text[]::uuid[])", args...)
		if err != nil {
			return err
		}
		if g.relationScopes == nil {
			g.relationScopes = relationScopes{}
		}
		var id string
		var matched metadata.RowScopes
		_, err = pgx.ForEachRow(rows, []any{&id, &matched}, func() error {
			g.relationScopes[records.Ref{Object: object, ID: id}] = matched
			return nil
		})
		if err != nil {
			return err
		}
	}
	return nil
}

func (t *recordTx) checkAccess(ref records.Ref, action string, fields []string) error {
	return t.checkAccessWith(nil, ref, action, fields)
}

// An everyone flag also writes the policy for its matching user list. Its
// relation grant can have a narrower scope than the record's update grant.
func fieldScopes(object string, d metadata.RecordAccess, action string) metadata.RowScopes {
	scopes := d.RequiredScopes(action)
	if object == "PlanningResource" && (action == "create" || action == "update") {
		scopes |= d.RequiredScopes("relate")
	}
	return scopes
}

func (t *recordTx) checkAccessWith(batch relationScopes, ref records.Ref, action string, fields []string) error {
	// The standard role is immutable. Assigning it to users and groups
	// remains a normal administrative relationship edit.
	if ref.Object == "Role" && ref.ID == metadata.GeneralRoleID && action == "update" {
		for _, field := range fields {
			if field != "users" && field != "groups" {
				return records.ErrForbidden
			}
		}
	}
	if err := t.allow(ref.Object, action); err != nil {
		return err
	}
	d := t.decisions[ref.Object]
	matched := metadata.ScopeAll
	needed := d.Scopes(action)
	if len(fields) != 0 {
		needed = fieldScopes(ref.Object, d, action)
	}
	if mask, ok := batch[ref]; ok {
		matched = mask
	} else if taskPrivateObject(ref.Object) || reservationObject(ref.Object) || needed&(metadata.ScopeOwn|metadata.ScopeGroup) != 0 {
		args := []any{ref.ID}
		expr := t.scopeExpr(ref.Object, d, needed, &args)
		if err := t.QueryRow(t.ctx, "SELECT "+expr+" FROM "+objectTable(ref.Object)+" o WHERE o.id=$1", args...).Scan(&matched); err != nil {
			return err
		}
	}
	if !d.Permits(action, matched, "") {
		return records.ErrNotFound
	}
	return t.checkFields(ref.Object, d, action, matched, fields)
}
func (t *recordTx) checkFields(object string, d metadata.RecordAccess, action string, matched metadata.RowScopes, fields []string) error {
	if d.Admin && matched&metadata.ScopeListGuest == 0 {
		return nil
	}
	for _, f := range fields {
		if !d.Permits(action, matched, f) {
			return records.ErrForbidden
		}
		if action == "read" {
			continue
		}
		if object == "PlanningResource" && !t.canSetBookingGrant(d, action, matched, f) {
			return records.ErrForbidden
		}
		// Compound writes replace every stored role, including identities of relation items.
		_, ft, exists := t.cat.RecordField(object, f)
		if !exists {
			return records.ErrInvalid
		}
		for _, a := range ft.Attributes {
			if a.Storage != "derived" && !d.PermitsValue(action, matched, f, f+a.Suffix) {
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

func (t *recordTx) checkReadableTargets(object string, ids []string) error {
	if err := t.allow(object, "read"); err != nil {
		return err
	}
	args := []any{ids, object}
	scope := t.scopeFilter(object, t.decisions[object], "read", &args)
	stmt := "SELECT count(*) FROM " + objectTable(object) + " o JOIN " + accountIdentities +
		" i ON i.id=o.id AND i.object_key=$2 LEFT JOIN " + lifecycle +
		" l ON l.id=o.id WHERE o.id=ANY($1::text[]::uuid[]) AND " + activeClause(object) + " AND " + scope
	var count int
	if err := t.QueryRow(t.ctx, stmt, args...).Scan(&count); err != nil {
		return err
	}
	if count != len(ids) {
		return records.ErrNotFound
	}
	return nil
}

// A configured ownership relation is an assignment. The normal create/update
// checks on the object, row and attributes still apply to every relation.
func (t *recordTx) checkRelationMutation(ep endpoint) error {
	return t.checkRelationWith(nil, ep)
}
func (t *recordTx) checkRelationWith(batch relationScopes, ep endpoint) error {
	d, err := t.decision(ep.anchor.Object)
	if err != nil {
		return err
	}
	return t.checkAccessWith(batch, ep.anchor, relationAction(d, ep.field), []string{ep.field})
}

func relationAction(d metadata.RecordAccess, field string) string {
	if field == d.OwnerField || field == d.GroupField {
		return "assign"
	}
	return "relate"
}

// An inverse edit changes the physical owner's field. A physical edit can also
// change a peer task or a logical group assignment on the other endpoint.
func (t *recordTx) oppositeWriteField(anchor endpoint, target records.Ref) (string, error) {
	if anchor.symmetricTaskLink() {
		return anchor.field, nil
	}
	b, _ := t.cat.RelationBinding(anchor.anchor.Object, anchor.field)
	if b.Reversed {
		return b.OwnerField, nil
	}
	if b.InverseField != "" && b.OwnerCardinality == "many" && anchor.anchor.Object == "Group" {
		d, err := t.decision(target.Object)
		if err != nil {
			return "", err
		}
		if b.InverseField == d.GroupField {
			return b.InverseField, nil
		}
	}
	return "", nil
}

// A retained member of an inverse assignment is still explicitly submitted.
// Validate it even when no physical UPDATE or edge insertion will be emitted.
func (t *recordTx) checkRetainedInverse(anchor endpoint, target records.Ref) error {
	return t.checkOtherEndpoint(anchor, target, false)
}

func (t *recordTx) checkOtherEndpoint(anchor endpoint, target records.Ref, fresh bool) error {
	return t.checkOtherWith(nil, anchor, target, fresh)
}
func (t *recordTx) checkOtherWith(batch relationScopes, anchor endpoint, target records.Ref, fresh bool) error {
	field, err := t.oppositeWriteField(anchor, target)
	if err != nil || field == "" {
		return err
	}
	if !records.WritableField(t.cat, t.actor, target.Object, field, fresh) {
		return records.ErrForbidden
	}
	action := "update"
	if fresh {
		action = "create"
	}
	if err := t.checkAccessWith(batch, target, action, []string{field}); err != nil {
		return err
	}
	return t.checkRelationWith(batch, endpoint{target, field})
}

// A retained membership may coexist with a change to the same target's ownership.
func (g *recordGraph) checkFinalInverse(anchor endpoint, target records.Ref) error {
	if !g.changed[target] {
		return nil
	}
	return g.t.checkOtherWith(g.relationScopes, anchor, target, g.isNew(target))
}

func (g *recordGraph) writtenEndpoints() (map[endpoint]bool, error) {
	out := make(map[endpoint]bool)
	for ep := range g.single {
		out[ep] = true
	}
	for e := range g.edges {
		out[e.owner] = true
		field, err := g.t.oppositeWriteField(e.owner, e.target)
		if err != nil {
			return nil, err
		}
		if field != "" {
			out[endpoint{e.target, field}] = true
		}
	}
	return out, nil
}

// Check the submitted logical endpoint and the physical owner of an inverse
// write. A submitted empty/no-op replacement needs the same authorization.
func (g *recordGraph) checkRelationMutations(before bool) error {
	endpoints, err := g.writtenEndpoints()
	if err != nil {
		return err
	}
	for ep := range g.scopes {
		endpoints[ep] = true
	}
	for ep := range endpoints {
		if before && g.isNew(ep.anchor) {
			continue
		}
		if err := g.t.checkRelationWith(g.relationScopes, ep); err != nil {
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
	endpoints, err := g.writtenEndpoints()
	if err != nil {
		return err
	}
	invalidate := false
	changedMembership := false
	for _, node := range g.nodes {
		if node.ref.Object == "TaskList" && !node.create {
			_, category := node.data.Columns["private"]
			_, sharing := node.data.Columns["sharingEnabled"]
			if category || sharing {
				invalidate = true
			}
		}
	}
	for ep := range endpoints {
		action := "update"
		if g.isNew(ep.anchor) {
			action = "create"
		}
		if err := g.t.checkAccessWith(g.relationScopes, ep.anchor, action, []string{ep.field}); err != nil {
			return err
		}
		d := g.t.decisions[ep.anchor.Object]
		membership := ep.anchor.Object == "Role" && ep.field == "users" || ep.anchor.Object == "Group" && (ep.field == "users" || ep.field == "roles")
		changedMembership = changedMembership || membership
		if membership || !g.isNew(ep.anchor) && (ep.field == d.OwnerField || ep.field == d.GroupField || ep.anchor.Object == "Task" && (ep.field == "list" || ep.field == "parentTask") || ep.anchor.Object == "TaskList" && ep.field == "members") {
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
		g.relationScopes = nil
		g.t.membership = nil
		clear(g.t.decisions)
		clear(g.t.permissions)
	}
	if invalidate {
		return bumpRecordACLRevision(g.t.ctx, g.t.Tx)
	}
	return nil
}
