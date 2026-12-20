package publication

import (
	"context"
	"encoding/json"
	"maps"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
)

// RestoreArchive publishes the imported policies, definitions and SQL state
// as one decision. Preview runs the same DDL and data writes in a transaction
// that is rolled back, without staging any source files.
func (s *Service) RestoreArchive(ctx context.Context, p access.Principal, base string, plan *transfer.RestorePlan, apply bool) (string, error) {
	s.publishLock.Lock()
	defer s.publishLock.Unlock()
	if s.db.PublishRestore == nil || plan == nil {
		return "", records.ErrUnavailable
	}
	if err := s.recoverPending(ctx); err != nil {
		return "", err
	}
	current := s.Snapshot()
	if current == nil || current.Digest() != base {
		return "", metadata.ErrRevisionConflict
	}
	for key := range current.RecordObjects() {
		if current.InstanceObject(key) {
			return "", transfer.ErrRestoreNotEmpty
		}
	}
	var src sources
	var changes Changes
	var err error
	if len(plan.Objects)+len(plan.Catalogs) > 0 {
		src, changes, err = s.prepareDefinitions(ctx, base, plan.Objects, plan.Catalogs)
	} else {
		src, err = s.sources(ctx)
	}
	if err != nil {
		return "", err
	}
	if src.roles == nil {
		src.roles = metadata.RoleKeys{}
	}
	for role := range plan.Roles {
		if src.roles[role] != "" {
			return "", transfer.ErrRestoreNotEmpty
		}
	}
	maps.Copy(src.roles, plan.Roles)
	changes.Roles = map[string]json.RawMessage{}
	source := maps.Clone(src.observed)
	if source == nil {
		source = map[string][]byte{}
	}
	if changes.Admin == nil {
		changes.Admin = map[string]json.RawMessage{}
	}
	// General is provisioned by installation, so explicit permissions must
	// update its existing policy rather than inserting a second role.
	if grants := plan.Admin[metadata.GeneralRoleID]; len(grants) > 0 {
		prior, ok := current.RoleDefinition(metadata.GeneralRoleKey)
		if !ok {
			return "", transfer.SectionError("legacy_permission")
		}
		next, _ := current.RoleDefinition(metadata.GeneralRoleKey)
		if err := restoreAdminGrants(current, next, grants); err != nil {
			return "", err
		}
		base, err := previousRecipe(src.prior[metadata.GeneralRoleTemplatePath])
		if err != nil {
			return "", err
		}
		changes.Roles[metadata.GeneralRoleKey], err = roleDocument(next, base)
		if err != nil {
			return "", err
		}
		admin, _, err := current.MigrateRoleResources(src.roles, metadata.GeneralRoleKey, prior, next, source, false)
		if err != nil {
			return "", err
		}
		for res, doc := range admin {
			source["acl/admin/"+res+".json"] = doc
			changes.Admin[res] = doc
		}
	}
	for key, id := range plan.Roles {
		// A migrated role starts with no future grants. Per-object rights below
		// are complete snapshots, independent from the destination's defaults.
		t, err := metadata.ReadGeneralRoleTemplate(src.factory)
		if err != nil {
			return "", err
		}
		for action := range t.Objects.Actions {
			t.Objects.Actions[action] = "none"
		}
		for _, group := range []map[string]map[string]bool{t.Admin, t.Files} {
			for _, actions := range group {
				for action := range actions {
					actions[action] = false
				}
			}
		}
		if err := restoreAdminGrants(current, t, plan.Admin[id]); err != nil {
			return "", err
		}
		admin, files, err := current.MaterializeRoleResources(src.roles, key, t, source)
		if err != nil {
			return "", err
		}
		for res, doc := range admin {
			source["acl/admin/"+res+".json"] = doc
			changes.Admin[res] = doc
		}
		if changes.Files == nil {
			changes.Files = map[string]json.RawMessage{}
		}
		for res, doc := range files {
			source["acl/files/"+res+".json"] = doc
			changes.Files[res] = doc
		}
		changes.Roles[key], err = roleDocument(t, nil)
		if err != nil {
			return "", err
		}
	}
	candidate, err := src.candidate(changes)
	if err != nil {
		return "", invalidChange(err)
	}
	if changes.ACL == nil {
		changes.ACL = map[string]json.RawMessage{}
	}
	for name, policy := range plan.Policies {
		// Import custom roles and ownership, never a previous release's
		// General grants. Apply the same policy in preview and at commit.
		raw, err := candidate.ACLOverrideWithRoleKeys(name, candidate.WithFactoryGeneral(policy), src.roles)
		if err != nil {
			return "", transfer.SectionError("legacy_permission")
		}
		if raw != nil {
			changes.ACL[name] = raw
		}
	}
	next, err := src.changedCatalog(current, changes)
	if err != nil {
		return "", err
	}
	view, err := plan.ConvertPresentation(next)
	if err != nil {
		return "", err
	}
	plan.SetPresentation(view)
	if !apply {
		return base, s.db.PublishRestore(ctx, next, base, p, plan, false)
	}
	var writeErr error
	revision, err := s.save(ctx, src, base, changes, func(c *metadata.Catalog, expected string) error {
		writeErr = s.db.PublishRestore(ctx, c, expected, p, plan, true)
		return writeErr
	})
	if err == nil && writeErr != nil {
		return "", writeErr
	}
	return revision, err
}

func restoreAdminGrants(c *metadata.Catalog, t metadata.RoleTemplate, grants map[string]map[string]bool) error {
	for res, actions := range grants {
		for op, allow := range actions {
			if t.Admin[res] == nil || !c.ValidResourceAction("admin", res, op) {
				return transfer.SectionError("legacy_permission")
			}
			t.Admin[res][op] = allow
		}
	}
	return nil
}
