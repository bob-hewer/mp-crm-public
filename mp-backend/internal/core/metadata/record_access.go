package metadata

import (
	"maps"
	"slices"

	"mpcrm/internal/core/access"
)

// RecordAccess combines the published object grants with live membership for a request.
// Adapters use Scopes to filter rows and pass the matched scope bits to the field checks.
type RecordAccess struct {
	Admin  bool
	Groups []string
	ObjectACL
	// A shared catalog index unless the actor has additional restrictions.
	restricted     map[string]bool
	personalLists  bool
	taskNavigation []string
}

// Each bit denotes a predicate satisfied by THIS row. Keep fields paired with
// their role's predicate; independently unioning scopes and fields leaks values.
type RowScopes int

const (
	ScopeAll RowScopes = 1 << iota
	ScopeOwn
	ScopeGroup
	// A restriction on a matched row, never an additional role grant.
	ScopeListGuest
	// Only the immutable owner of a personal list. A shared list never
	// matches this predicate, even when its creator is the actor.
	ScopePersonalList
	// AnyScope covers the ordinary role scopes. PotentialScopes includes
	// personal operations when describing an object before selecting a row.
	AnyScope        = ScopeAll | ScopeOwn | ScopeGroup
	PotentialScopes = AnyScope | ScopePersonalList
)

// matchingScopes lists the row predicates that independently satisfy this level.
func matchingScopes(scope string) RowScopes {
	switch scope {
	case "all":
		return ScopeAll
	case "own":
		return ScopeOwn
	case "group":
		return ScopeOwn | ScopeGroup
	}
	return 0
}

func (d RecordAccess) Permits(action string, matched RowScopes, field string) bool {
	return d.PermitsValue(action, matched, field, "")
}

func writesField(action string) bool {
	return action == "create" || action == "update" || action == "assign" || action == "relate"
}

// Personal organization is part of Tasks. Keep any existing role's
// field and attribute restrictions on operations it already grants.
func (d RecordAccess) personalScope(action string) RowScopes {
	if !d.personalLists {
		return 0
	}
	switch action {
	case "read", "create", "update", "relate", "delete":
		for _, grant := range d.Grants {
			if grant.Action == action {
				return 0
			}
		}
		return ScopePersonalList
	}
	return 0
}

func (d RecordAccess) PermitsValue(action string, matched RowScopes, field, attribute string) bool {
	if matched&ScopeListGuest != 0 {
		// An invitation covers tasks, not the owner's list settings.
		if action != "read" && action != "read_feed" || field == "members" || field == "sharingEnabled" || field == "folder" || field == "position" {
			return false
		}
	}
	if d.Admin {
		// Additional row restrictions such as task list privacy can exclude
		// the row even when all ordinary object actions are allowed.
		return matched != 0
	}
	if d.restricted != nil && d.restricted[field] {
		return false
	}
	// A read grant from any membership can supply the prerequisite, but it
	// must cover this same row, field and stored attribute.
	if field != "" && writesField(action) && !d.PermitsValue("read", matched, field, attribute) {
		return false
	}
	action = grantAction(action)
	if matched&ScopePersonalList != 0 && d.personalScope(action) != 0 {
		// Only built-in menu settings can be written through this rule.
		switch field {
		case "", "name", "icon", "color", "position", "private", "sharingEnabled", "members", "folder", "bookingEnabled":
			return true
		}
		return action == "read" && (field == "board" || field == "owner" || field == "createdBy")
	}
	if action == "read" && d.taskNavigation != nil && matched&ScopeAll != 0 {
		return field == "" || slices.Contains(d.taskNavigation, field)
	}
	for _, g := range d.Grants {
		if g.Action != action || matched&matchingScopes(g.Scope) == 0 {
			continue
		}
		if field == "" {
			return attribute == ""
		}
		if level, explicit := g.FieldAccess[field]; explicit {
			if !level.allows(matched) {
				continue
			}
		} else if g.Fields != nil && !slices.Contains(g.Fields, field) {
			continue
		}
		if v, set := g.AttributeAccess[attribute]; attribute != "" && set && !v.allows(matched) {
			continue
		}
		return true
	}
	return false
}
func (d RecordAccess) Scopes(action string) RowScopes {
	if d.Admin {
		return ScopeAll
	}
	action = grantAction(action)
	scopes := d.personalScope(action)
	if action == "read" && d.taskNavigation != nil {
		scopes |= ScopeAll
	}
	for _, grant := range d.Grants {
		if grant.Action == action {
			scopes |= matchingScopes(grant.Scope)
		}
	}
	return scopes
}

// RequiredScopes includes predicates needed for projection and writes on
// admitted rows. Only Scopes may decide whether the row itself is admitted.
func (d RecordAccess) RequiredScopes(action string) RowScopes {
	if d.Admin {
		return ScopeAll
	}
	action = grantAction(action)
	scopes := d.Scopes(action)
	if writesField(action) {
		scopes |= d.personalScope("read")
	}
	for _, grant := range d.Grants {
		if grant.Action == action {
			scopes |= grant.requiredScopes()
		} else if grant.Action == "read" && writesField(action) {
			// ScopeAll is always present on admitted rows. Scoped read
			// exceptions still need the corresponding ownership predicates.
			scopes |= grant.requiredScopes() & (ScopeOwn | ScopeGroup)
		}
	}
	return scopes
}

func (grant RoleGrant) requiredScopes() RowScopes {
	scopes := matchingScopes(grant.Scope)
	for _, exceptions := range [...]map[string]AccessLevel{grant.FieldAccess, grant.AttributeAccess} {
		for _, level := range exceptions {
			scopes |= matchingScopes(string(level))
		}
	}
	return scopes
}

// AllowsObject covers the authority required before applying row- and field-specific grants.
func (d RecordAccess) AllowsObject(object, action string) bool {
	if action == "assign" && d.AssigneeField() == "" && d.GroupField == "" {
		return false
	}
	if action != "read" {
		switch object {
		case "User":
			return false
		case "Role", "Group":
			if !d.Admin {
				return false
			}
		}
	}
	return d.Permits(action, PotentialScopes, "")
}

// Module access and object grants are independent. Shared identities
// remain subject to their own ACL in either workspace.
func (c *Catalog) allowsObjectModule(object string, actor access.Membership) bool {
	module := "crm"
	switch object {
	case "User", "Role", "Group":
		return true
	case "Task", "TaskFolder", "TaskList", "TaskBoard", "TaskType", "TaskStage",
		"PlanningResource", "ResourceSection", "ResourceWorkingHours", "Booking", "Occupancy":
		module = "tasks"
	}
	return c.AllowsResource("admin", module, "read", actor)
}

// limitToRead applies the combined read scope to the actor's detached grants.
// A grant from another membership can supply read. Keep field exceptions
// attached to their own action even when several grants end up at one level.
func (d *RecordAccess) limitToRead() {
	read := d.Scopes("read")
	if read == 0 {
		d.Grants = nil
		return
	}
	if read&ScopeAll != 0 {
		return
	}
	for i, grant := range d.Grants {
		if grant.Action == ProtectedFieldsAction || grant.Action == "read" {
			continue
		}
		if read&ScopeGroup == 0 {
			d.Grants[i].Scope = "own"
		} else if grant.Scope == "all" {
			d.Grants[i].Scope = "group"
		}
	}
}

// RecordPermissions selects just the role grants needed to serve this actor.
func (c *Catalog) RecordPermissions(object string, actor access.Membership) (RecordAccess, bool) {
	if !c.HasRecordObject(object) {
		return RecordAccess{}, false
	}
	roles := actor.Roles
	if actor.Administrator || !c.allowsObjectModule(object, actor) {
		roles = nil
	}
	policy, ok := c.RecordACL(object, roles)
	if !ok {
		return RecordAccess{}, false
	}
	d := RecordAccess{Admin: actor.Administrator, Groups: actor.Groups, ObjectACL: policy}
	d.limitToRead()
	d.personalLists = object == "TaskList" && len(roles) != 0
	// Supply only built-in navigation fields when a task reader has no
	// explicit structure grant. Keep the ordinary read prerequisite for
	// writes and never widen a scope or field policy from another role.
	if len(roles) > 0 && len(policy.Grants) == 0 {
		d.taskNavigation = c.taskNavigationFields(object, roles)
	}
	// Resolve the extra object-wide permission once for all row masks.
	if protected := c.recordFields[object].protected; protected != nil && d.Scopes(ProtectedFieldsAction)&ScopeAll == 0 {
		d.restricted = protected
	}
	// Identity labels and ordinary links keep their record permissions.
	// All six endpoints of the membership graph need the same additional
	// grant, including the inverse fields shown on a user card.
	var memberships []string
	switch object {
	case "User":
		memberships = []string{"roles", "groups"}
	case "Group":
		memberships = []string{"roles", "users"}
	case "Role":
		memberships = []string{"groups", "users"}
	}
	if memberships != nil && !c.AllowsResource("admin", "roles", "read", actor) {
		hidden := map[string]bool{}
		maps.Copy(hidden, d.restricted)
		for _, name := range memberships {
			hidden[name] = true
		}
		d.restricted = hidden
	}
	return d, true
}

func (c *Catalog) taskNavigationFields(object string, roles map[string]bool) []string {
	if object != "TaskList" && object != "TaskFolder" && object != "TaskBoard" {
		return nil
	}
	canRead := func(key string) bool {
		policy, _ := c.RecordACL(key, roles)
		return slices.ContainsFunc(policy.Grants, func(g RoleGrant) bool { return g.Action == "read" })
	}
	if !canRead("Task") {
		return nil
	}
	switch object {
	case "TaskList":
		return []string{"name", "icon", "color", "position", "private", "folder", "board"}
	case "TaskFolder":
		return []string{"name", "position"}
	case "TaskBoard":
		if canRead("Booking") && canRead("Occupancy") {
			return []string{"name", "list", "crmObject", "resources", "autoBooking"}
		}
	}
	return nil
}

// BookingExclusions intersects the exceptions of roles contributing this
// action. A legacy read-only grant cannot cancel a booking write restriction.
func (c *Catalog) BookingExclusions(actor access.Membership, action string) []string {
	if actor.Administrator {
		return nil
	}
	counts := map[string]int{}
	roles := 0
	var last string
	// Canonical ACL groups scopes for the same role together.
	policy, _ := c.RecordACL("Booking", actor.Roles)
	for _, grant := range policy.Grants {
		if grant.Action != action || grant.RoleID == last {
			continue
		}
		last = grant.RoleID
		ids := c.roleDefinitions[c.roleKeys.byID[last]].DeniedBookingResources
		if len(ids) == 0 {
			return nil
		}
		roles++
		for _, id := range ids {
			counts[id]++
		}
	}
	var denied []string
	for id, count := range counts {
		if count == roles {
			denied = append(denied, id)
		}
	}
	slices.Sort(denied)
	return denied
}
