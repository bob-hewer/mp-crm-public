package publication

import (
	"context"
	"encoding/json"
	"maps"
	"slices"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
)

// PreviewImport resolves incoming catalog references against the same
// candidate and accepted source revision that SubmitImport will use.
func (s *Service) PreviewImport(ctx context.Context, expected string, in transfer.ImportDefinitions) (*metadata.Catalog, error) {
	s.publishLock.Lock()
	defer s.publishLock.Unlock()
	src, changes, err := s.prepareImport(ctx, expected, in)
	if err != nil {
		return nil, err
	}
	return src.changedCatalog(s.Snapshot(), changes)
}

// SubmitImport uses the standard source journal. The same SQL transaction
// accepts the candidate catalog and imports the selected record pages.
func (s *Service) SubmitImport(ctx context.Context, p access.Principal, expected string, in transfer.ImportDefinitions, pages [][]records.Node, check *records.ImportCheck) (string, error) {
	if s.db.PublishImport == nil {
		return "", records.ErrUnavailable
	}
	s.publishLock.Lock()
	defer s.publishLock.Unlock()
	src, changes, err := s.prepareImport(ctx, expected, in)
	if err != nil {
		return "", err
	}
	// Recovery can confirm the catalog digest, but another publisher may
	// have accepted identical definitions without this particular payload.
	var importErr error
	revision, err := s.save(ctx, src, expected, changes, func(next *metadata.Catalog, base string) error {
		if next.Digest() == base && len(in.Settings) == 0 {
			return metadata.ErrRevisionConflict
		}
		importErr = s.db.PublishImport(ctx, next, base, p, pages, check, in)
		return importErr
	})
	if err == nil && importErr != nil {
		return "", importErr
	}
	return revision, err
}

// Compile definitions first so that the new object and its actual fields are
// available to ACL validation. The intermediate catalog is never activated.
func (s *Service) prepareImport(ctx context.Context, expected string, in transfer.ImportDefinitions) (sources, Changes, error) {
	var src sources
	var changes Changes
	var err error
	if len(in.Objects)+len(in.Catalogs) > 0 {
		src, changes, err = s.prepareDefinitions(ctx, expected, in.Objects, in.Catalogs)
	} else {
		if err = s.recoverPending(ctx); err == nil {
			src, err = s.sources(ctx)
		}
	}
	changes.Messages = in.Messages
	if err != nil || len(in.Roles) == 0 {
		return src, changes, err
	}
	active := s.Snapshot()
	if active == nil || active.Digest() != expected {
		return src, changes, metadata.ErrRevisionConflict
	}
	candidate, err := src.changedCatalog(active, changes)
	if err != nil {
		return src, changes, err
	}
	if !candidate.HasSameACLOverrides(active) {
		return src, changes, records.ErrForbidden
	}
	source := maps.Clone(src.observed)
	if source == nil {
		source = map[string][]byte{}
	}
	if changes.Roles == nil {
		changes.Roles = map[string]json.RawMessage{}
	}
	if changes.Admin == nil {
		changes.Admin = map[string]json.RawMessage{}
	}
	if changes.Files == nil {
		changes.Files = map[string]json.RawMessage{}
	}
	if changes.ACL == nil {
		changes.ACL = map[string]json.RawMessage{}
	}
	policies := map[string]metadata.ObjectACL{}
	for _, role := range in.Roles {
		if slices.Contains(active.ProtectedRoleIDs(), role.ID) {
			return src, changes, records.ErrForbidden
		}
		if role.Create {
			if src.roles[role.Key] != "" {
				return src, changes, records.ErrConflict
			}
			src.roles[role.Key] = role.ID
		} else if src.roles[role.Key] != role.ID {
			return src, changes, records.ErrConflict
		}
		var baseline *metadata.RoleTemplate
		if role.Key == metadata.GeneralRoleKey {
			baseline, err = previousRecipe(src.prior[metadata.GeneralRoleTemplatePath])
			if err != nil {
				return src, changes, err
			}
		}
		raw, err := roleDocument(role.Definition, baseline)
		if err != nil {
			return src, changes, err
		}
		if _, err = metadata.DecodeRoleDefinition(role.Key, raw); err != nil {
			return src, changes, records.ErrInvalid
		}
		changes.Roles[role.Key] = raw
		var admin, files map[string]json.RawMessage
		if role.Create {
			admin, files, err = candidate.SeedRoleResources(src.roles, []string{role.Key}, role.Definition, source)
		} else {
			old, _ := candidate.EffectiveRoleDefinition(role.Key)
			admin, files, err = candidate.MigrateRoleResources(src.roles, role.Key, old, role.Definition, source, false)
		}
		if err != nil {
			return src, changes, invalidChange(err)
		}
		for k, v := range admin {
			changes.Admin[k] = v
			source["acl/admin/"+k+".json"] = v
		}
		for k, v := range files {
			changes.Files[k] = v
			source["acl/files/"+k+".json"] = v
		}
		for object, grants := range role.Policies {
			policy, ok := policies[object]
			if !ok {
				policy, ok = candidate.ObjectACL(object)
				if !ok {
					return src, changes, records.ErrNotFound
				}
			}
			policy.Grants = slices.DeleteFunc(policy.Grants, func(g metadata.RoleGrant) bool { return g.RoleID == role.ID })
			for _, g := range grants {
				if g.RoleID != role.ID {
					return src, changes, records.ErrInvalid
				}
				policy.Grants = append(policy.Grants, g)
			}
			policies[object] = policy
		}
	}
	for object, policy := range policies {
		changes.ACL[object], err = candidate.ACLOverrideWithRoleKeys(object, policy, src.roles)
		if err != nil {
			return src, changes, &records.FieldError{Object: object, Path: "/roles", Code: "incompatible_mapping"}
		}
	}
	return src, changes, nil
}
