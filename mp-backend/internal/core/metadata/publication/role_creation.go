package publication

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"maps"
	"path"
	"slices"
	"strings"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

func (s *Service) pendingRoles(ctx context.Context) (metadata.RoleKeys, error) {
	if s.db.PendingRoleKeys == nil {
		return nil, nil
	}
	return s.db.PendingRoleKeys(ctx)
}

// PublishPendingRoles is safe after a lost response. SQL acknowledges the
// selected identities with their accepted publication. Calling it for a
// record operation must never publish an operator's unsubmitted file edits.
func (s *Service) PublishPendingRoles(ctx context.Context) error {
	s.publishLock.Lock()
	defer s.publishLock.Unlock()
	if err := s.recoverPending(ctx); err != nil {
		return err
	}
	pending, err := s.pendingRoles(ctx)
	if err != nil || len(pending) == 0 {
		return err
	}
	current := s.Snapshot()
	if current == nil {
		return records.ErrUnavailable
	}
	src, err := s.sources(ctx)
	if err != nil {
		return err
	}
	if src.accepted != current.Digest() || !maps.EqualFunc(src.prior, src.observed, bytes.Equal) {
		return metadata.ErrRevisionConflict
	}
	changes := Changes{}
	candidate, err := src.candidate(changes)
	if err != nil {
		return err
	}
	if candidate.Digest() != current.Digest() {
		return metadata.ErrRevisionConflict
	}
	if err = src.seedRoles(candidate, &changes, pending, nil, false); err != nil {
		return err
	}
	_, err = s.save(ctx, src, current.Digest(), changes, func(next *metadata.Catalog, expected string) error {
		return s.db.Apply(ctx, next.WithInitializedRoles(pending, true), false, expected)
	})
	return err
}

// Initialize each new role everywhere, and each new object for all known
// roles. Backfilling an old installation never grants historical roles new
// rights on an existing object.
func (src sources) seedRoles(c *metadata.Catalog, ch *Changes, pending metadata.RoleKeys, newObjects map[string]bool, operator bool) error {
	for key, id := range pending {
		if src.roles[key] != id || key == metadata.GeneralRoleKey {
			return errors.New("role directory changed during publication")
		}
	}
	if ch.ACL == nil {
		ch.ACL = map[string]json.RawMessage{}
	}
	missing, err := c.InitialObjectPolicies()
	if err != nil {
		return err
	}
	for obj, raw := range missing {
		if _, set := ch.ACL[obj]; !set {
			ch.ACL[obj] = raw
		}
	}
	// An installation ACL is mandatory for each custom object. If a previously
	// accepted file disappeared, restore it instead of regranting its seed rights.
	restored := false
	for obj := range missing {
		file := metadata.ObjectACLPath(obj)
		if prior := src.prior[file]; prior != nil && src.observed[file] == nil {
			ch.ACL[obj] = prior
			restored = true
		}
	}
	if src.prior[metadata.GeneralRoleTemplatePath] != nil {
		for file, raw := range src.prior {
			if src.observed[file] != nil {
				continue
			}
			name := strings.TrimSuffix(path.Base(file), ".json")
			switch path.Dir(file) {
			case metadata.ObjectACLDirectory:
				if _, ok := c.ObjectACL(name); ok {
					ch.ACL[name] = raw
					restored = true
				}
			case "acl/admin", "acl/files":
				policy, err := c.ResetResourcePolicy(path.Base(path.Dir(file)), name, src.roles)
				if err != nil {
					return err
				}
				if policy == nil {
					continue
				}
				if path.Dir(file) == "acl/admin" {
					if ch.Admin == nil {
						ch.Admin = map[string]json.RawMessage{}
					}
					ch.Admin[name] = policy
				} else {
					if ch.Files == nil {
						ch.Files = map[string]json.RawMessage{}
					}
					ch.Files[name] = policy
				}
				restored = true
			}
		}
	}
	if restored || (ch.count() > 0 && (len(pending) > 0 || len(newObjects) > 0)) {
		c, err = src.candidate(*ch)
		if err != nil {
			return err
		}
	}
	defs, edits, err := src.roleDefinitions(c, ch, pending, operator)
	if err != nil {
		return err
	}
	if len(defs) == 0 {
		return nil
	}
	if ch.count() > 0 {
		c, err = src.candidate(*ch)
		if err != nil {
			return err
		}
	}
	source := maps.Clone(src.observed)
	maps.Copy(source, src.overlay)
	mergeResources := func(admin, files map[string]json.RawMessage) {
		if ch.Admin == nil {
			ch.Admin = map[string]json.RawMessage{}
		}
		if ch.Files == nil {
			ch.Files = map[string]json.RawMessage{}
		}
		maps.Copy(ch.Admin, admin)
		maps.Copy(ch.Files, files)
		for k, v := range admin {
			source["acl/admin/"+k+".json"] = v
		}
		for k, v := range files {
			source["acl/files/"+k+".json"] = v
		}
	}
	mergeResources(ch.Admin, ch.Files)
	for _, e := range edits {
		for obj := range c.Definitions().Objects {
			if newObjects[obj] {
				continue
			}
			var raw json.RawMessage
			var err error
			if e.key == metadata.GeneralRoleKey && e.pin && src.freshInstall && src.observed[metadata.ObjectACLPath(obj)] == nil {
				raw, err = c.InitialFactoryGeneral(obj, e.next)
			} else {
				raw, err = c.MigrateObjectRole(obj, e.key, e.old, e.next)
			}
			if err != nil {
				return err
			}
			if raw != nil {
				ch.ACL[obj] = raw
			}
		}
		var admin, files map[string]json.RawMessage
		if e.key == metadata.GeneralRoleKey && e.pin && src.freshInstall {
			admin, files, err = c.MaterializeRoleResources(src.roles, e.key, e.next, source)
		} else {
			admin, files, err = c.MigrateRoleResources(src.roles, e.key, e.old, e.next, source, e.pin)
		}
		if err != nil {
			return err
		}
		mergeResources(admin, files)
		c, err = src.candidate(*ch)
		if err != nil {
			return err
		}
	}
	newDefs := map[string]metadata.RoleTemplate{}
	for k := range pending {
		newDefs[k] = defs[k]
	}
	for obj := range c.Definitions().Objects {
		var raw json.RawMessage
		if newObjects[obj] && src.observed[metadata.ObjectACLPath(obj)] != nil {
			raw, err = c.ObjectPolicyWithNewRoles(obj, defs)
		} else if newObjects[obj] {
			raw, err = c.NewObjectPolicy(obj, defs)
		} else if len(pending) > 0 {
			raw, err = c.ObjectPolicyWithNewRoles(obj, newDefs)
		} else {
			continue
		}
		if err != nil {
			return err
		}
		ch.ACL[obj] = raw
	}
	for _, key := range slices.Sorted(maps.Keys(pending)) {
		admin, files, err := c.SeedRoleResources(src.roles, []string{key}, defs[key], source)
		if err != nil {
			return err
		}
		mergeResources(admin, files)
	}
	return nil
}
