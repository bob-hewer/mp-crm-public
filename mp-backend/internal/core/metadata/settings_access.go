package metadata

import (
	"fmt"
	"maps"
	"slices"

	"mpcrm/internal/core/access"
)

// SectionAccess keeps the administrator's choices even while a section is
// closed. The published resource policies contain only executable grants.
type SectionAccess struct {
	Read       bool     `json:"read"`
	Update     bool     `json:"update"`
	DenyRead   []string `json:"denyRead,omitempty"`
	DenyUpdate []string `json:"denyUpdate,omitempty"`
}

var settingsSections = map[string][]string{
	"schema":       {"metadata", "catalogs", "localization"},
	"automation":   {"automations", "actions"},
	"access":       {"users", "groups", "roles"},
	"integrations": {"apiKeys", "outgoing"},
	"system":       {"storage", "audit", "jobs"},
}

// UpgradeSettings merges the effective commands of each subsection. Capture
// the original update grant before combining key creation and management,
// since only managers used to have access to outgoing subscriptions.
func (t *RoleTemplate) UpgradeSettings(legacy bool) {
	if legacy {
		keys := t.Admin["apiKeys"]["update"]
		t.Admin["outgoing"] = map[string]bool{"read": keys, "update": keys}
		t.Admin["groups"] = map[string]bool{"read": t.Admin["roles"]["read"]}
		for _, name := range []string{"catalogs", "localization"} {
			t.Admin[name] = map[string]bool{"read": t.Admin["metadata"]["read"], "update": t.Admin["metadata"]["update"]}
		}
	}
	if t.Settings == nil {
		t.Settings = map[string]SectionAccess{}
	}
	for name, children := range settingsSections {
		if prior, ok := t.Settings[name]; ok && t.sectionMatches(name, prior) {
			// Disabled parents and explicit child denials can describe the
			// same executable policy. Keep the selected inheritance mode.
			continue
		}
		var section SectionAccess
		for _, child := range children {
			actions := t.Admin[child]
			edit := actions["create"] || actions["update"]
			if child == "automations" {
				edit = edit || t.Admin["triggers"]["update"] || t.Admin["webhooks"]["update"]
			}
			if !legacy {
				edit = edit && actions["read"]
			}
			if actions["read"] || edit {
				section.Read = true
			} else {
				section.DenyRead = append(section.DenyRead, child)
			}
			if edit {
				section.Update = true
			} else if _, editable := actions["update"]; editable {
				section.DenyUpdate = append(section.DenyUpdate, child)
			}
		}
		if !section.Read {
			section.DenyRead = nil
		}
		if !section.Update {
			section.DenyUpdate = nil
		}
		t.Settings[name] = section
		t.applySection(name, section)
	}
}

func (s SectionAccess) allows(child, action string) bool {
	if !s.Read || slices.Contains(s.DenyRead, child) {
		return false
	}
	return action == "read" || s.Update && !slices.Contains(s.DenyUpdate, child)
}

// InheritSetting initializes a new subsection in an already grouped role.
// An older ungrouped role is handled separately by UpgradeSettings.
func (t *RoleTemplate) InheritSetting(child string, actions map[string]bool) {
	for name, children := range settingsSections {
		if slices.Contains(children, child) {
			for op := range actions {
				actions[op] = t.Settings[name].allows(child, op)
			}
			break
		}
	}
	t.Admin[child] = actions
}

func (t *RoleTemplate) applySection(name string, section SectionAccess) {
	for _, child := range settingsSections[name] {
		for op := range t.Admin[child] {
			t.Admin[child][op] = section.allows(child, op)
		}
		if child == "automations" {
			t.Admin["triggers"]["update"] = section.allows(child, "update")
			t.Admin["webhooks"]["update"] = section.allows(child, "update")
		}
	}
}

func (t *RoleTemplate) sectionMatches(name string, section SectionAccess) bool {
	for _, child := range settingsSections[name] {
		for op, granted := range t.Admin[child] {
			if granted != section.allows(child, op) {
				return false
			}
		}
		if child == "automations" {
			edit := section.allows(child, "update")
			if t.Admin["triggers"]["update"] != edit || t.Admin["webhooks"]["update"] != edit {
				return false
			}
		}
	}
	return true
}

// AllowsSetting applies the view prerequisite at request time too. Raw
// resource grants remain available to the publisher for legacy upgrades.
func (c *Catalog) AllowsSetting(resource, action string, actor access.Membership) bool {
	if action != "read" && c.ValidResourceAction("admin", resource, "read") && !c.AllowsResource("admin", resource, "read", actor) {
		return false
	}
	return c.AllowsResource("admin", resource, action, actor)
}

// Check the exact shape before Go's decoder can silently convert null
// or a misspelled exception list to an unrestricted subsection.
func validateSettings(doc document) error {
	raw, present := doc["settings"]
	if !present {
		return nil
	}
	sections, ok := raw.(document)
	if !ok || len(sections) != len(settingsSections) {
		return fmt.Errorf("incomplete settings matrix")
	}
	for name, children := range settingsSections {
		row, ok := sections[name].(document)
		read, hasRead := row["read"].(bool)
		update, hasUpdate := row["update"].(bool)
		if !ok || !hasRead || !hasUpdate || update && (!read || name == "access") {
			return fmt.Errorf("invalid settings section %s", name)
		}
		for op, value := range row {
			switch op {
			case "read", "update":
			case "denyRead", "denyUpdate":
				items, ok := value.([]any)
				if !ok {
					return fmt.Errorf("invalid restrictions on %s", name)
				}
				seen := map[string]bool{}
				for _, item := range items {
					key, ok := item.(string)
					if !ok || !slices.Contains(children, key) || seen[key] ||
						op == "denyUpdate" && (name == "access" || key == "audit") {
						return fmt.Errorf("invalid restricted subsection on %s", name)
					}
					seen[key] = true
				}
			default:
				return fmt.Errorf("invalid settings column %s", op)
			}
		}
	}
	return nil
}

// ApplySettings translates only the edited matrix. Resource flags for the
// commands it owns are an effective projection, never another write path.
func (t *RoleTemplate) ApplySettings(displayed RoleTemplate) bool {
	if len(t.Settings) != len(settingsSections) {
		return false
	}
	for purpose, flags := range displayed.Files {
		if t.Files[purpose]["delete"] != flags["delete"] {
			return false
		}
	}
	for resource, flags := range displayed.Admin {
		if resource != "crm" && resource != "tasks" && resource != "sharedFilters" && !maps.Equal(t.Admin[resource], flags) {
			return false
		}
	}
	for name, section := range t.Settings {
		t.applySection(name, section)
	}
	return true
}
