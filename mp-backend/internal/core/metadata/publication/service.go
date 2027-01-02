package publication

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"reflect"
	"slices"
	"sync"
	"sync/atomic"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/utils/jsonutil"
)

// A daemon publishes only committed models. Holding the lock through activation
// prevents a slower local publisher from reinstalling an older in-memory copy.
type Service struct {
	cache          CatalogCache
	distribution   metadata.Documents
	compiler       metadata.Compiler
	factory        fs.FS
	instance       Instance
	db             Acceptance
	prepareRecords func(*metadata.Catalog)
	publishLock    sync.Mutex
	active         atomic.Pointer[metadata.Catalog]
}

func New(factory fs.FS, instance Instance, db Acceptance, prepareRecords func(*metadata.Catalog)) *Service {
	return &Service{factory: factory, instance: instance, db: db, prepareRecords: prepareRecords}
}

// ConfigureExpressionDepth sets the startup limit before loading or
// publishing any catalog. Later publications retain it until restart.
func (s *Service) ConfigureExpressionDepth(limit int) {
	s.compiler = metadata.Compiler{MaxHops: &limit}
}

// Activation keeps every request-time metadata view ready before exposing
// the new digest, whether publication or journal recovery supplied it.
func (s *Service) installLocal(c *metadata.Catalog) {
	if c != nil && s.prepareRecords != nil {
		s.prepareRecords(c)
	}
	s.active.Store(c)
}

func (s *Service) Snapshot() *metadata.Catalog { return s.active.Load() }

// ErrMigrationRequired distinguishes a missing installation step from a
// database that cannot be inspected or an installation that needs recovery.
var ErrMigrationRequired = errors.New("CRM metadata migration required")
var errMissingInstallation = errors.New("installed CRM schema is missing; restore the database")

// LoadAccepted activates only a previously committed catalog. Unlike Publish it
// cannot finish journals, repair inputs, adopt new role grants or issue DDL.
func (s *Service) LoadAccepted(ctx context.Context) error {
	s.publishLock.Lock()
	defer s.publishLock.Unlock()
	if s.db.SourceFiles == nil || s.db.Current == nil || s.db.Verify == nil {
		return errors.New("missing metadata verification adapter")
	}
	needsInstall, err := s.instance.NeedsInstall()
	if err != nil {
		return err
	}
	pending, err := s.instance.Pending()
	if err != nil {
		return err
	}
	if pending {
		// Only a publication may resolve the journal against the SQL receipt.
		accepted, err := s.db.Current(ctx)
		if err != nil {
			return err
		}
		if accepted == "" && !needsInstall {
			return errMissingInstallation
		}
		return fmt.Errorf("%w: pending source journal", ErrMigrationRequired)
	}
	src, err := s.readStartup(ctx, false)
	if err != nil {
		return err
	}
	if src.accepted == "" {
		// An existing but damaged namespace cannot bootstrap a new instance.
		prior, err := s.db.Current(ctx)
		if err != nil {
			return err
		}
		if prior != "" {
			return metadata.ErrRevisionConflict
		}
		if !needsInstall {
			return errMissingInstallation
		}
	}
	upgrades, err := src.sourceUpgrades()
	if err != nil {
		return err
	}
	if upgrades.count() != 0 {
		return fmt.Errorf("%w: metadata source upgrade", ErrMigrationRequired)
	}
	c := s.cachedCatalog(ctx, src)
	hit := c != nil
	if !hit {
		c, err = src.candidate(Changes{})
		if err != nil {
			return fmt.Errorf("load CRM definitions: %w", err)
		}
	}
	if src.accepted == "" {
		return fmt.Errorf("%w: first installation", ErrMigrationRequired)
	}
	if len(c.InlineChoiceObjects()) != 0 || len(c.UnnamedFieldCatalogs()) != 0 {
		return fmt.Errorf("%w: choice catalog upgrade", ErrMigrationRequired)
	}
	if c.MissingInverseFields() {
		return fmt.Errorf("%w: polymorphic inverse fields", ErrMigrationRequired)
	}
	c = src.acceptedCatalog(c, src.prior)
	// Verify the exact candidate, including the semantic transition if a
	// different definition has been prepared since the last publication.
	if err = s.db.Verify(ctx, c); err != nil {
		return err
	}
	if src.accepted != c.Digest() {
		return metadata.ErrRevisionConflict
	}
	if needsInstall || src.prior == nil || !maps.EqualFunc(src.prior, src.observed, bytes.Equal) {
		return fmt.Errorf("%w: metadata sources differ from the accepted snapshot", ErrMigrationRequired)
	}
	roles, err := s.pendingRoles(ctx)
	if err != nil {
		return err
	}
	// A changed factory recipe can require migration even if the effective
	// grants and the SQL model still have the same digest.
	changes := Changes{}
	if _, _, err := src.roleDefinitions(c, &changes, roles, true); err != nil {
		return err
	}
	if len(roles) != 0 || changes.count() != 0 || (src.database || src.instance.HasCustom()) && !c.HasFactoryGeneral() {
		return fmt.Errorf("%w: pending role changes", ErrMigrationRequired)
	}
	if err = src.verifyObserved(); err != nil {
		return err
	}
	if hit {
		s.installLocal(c)
	} else {
		s.activate(c)
	}
	return nil
}

func (s *Service) Publish(ctx context.Context) error {
	_, err := s.PublishCatalog(ctx)
	return err
}

// PublishCatalog returns the catalog accepted by this invocation, even if a
// later publication has already replaced it when a caller sends its response.
func (s *Service) PublishCatalog(ctx context.Context) (*metadata.Catalog, error) {
	return s.PublishWithReview(ctx, nil)
}

// PublishWithReview reports the original fields only after publication and
// journal recovery succeed. Inspect changed sources already held by this run.
func (s *Service) PublishWithReview(ctx context.Context, report func(metadata.CreationChange)) (*metadata.Catalog, error) {
	s.publishLock.Lock()
	defer s.publishLock.Unlock()
	src, err := s.readStartup(ctx, true)
	if err != nil {
		return nil, err
	}
	firstAllowed, err := s.instance.NeedsInstall()
	if err != nil {
		return nil, err
	}
	if !firstAllowed && s.db.SourceFiles != nil && src.accepted == "" {
		return nil, errMissingInstallation
	}
	c, changes, err := src.publicationInputs()
	if err != nil {
		return nil, fmt.Errorf("load CRM definitions: %w", err)
	}
	// Seed an editable directory only on clean installs. An import or a
	// later publication must never replace or recreate a user's directory.
	if firstAllowed && src.database && src.accepted == "" && len(src.observed) == 0 && !c.HasRecordObject("Contact") && !c.HasRecordObject("Contacts") {
		if changes.Objects == nil {
			changes.Objects = map[string]json.RawMessage{}
		}
		changes.Objects["Contact"] = json.RawMessage(`{"settings":{"objectType":"contact","label":"Contact","pluralLabel":"Contacts","translations":{"ru":{"label":"Контакт","pluralLabel":"Контакты"}}}}`)
		c, err = src.candidate(changes)
		if err != nil {
			return nil, err
		}
	}
	c, err = src.completeInverses(c, nil, &changes)
	if err != nil {
		return nil, err
	}
	var expected string
	if active := s.active.Load(); active != nil {
		expected = active.Digest()
	}
	legacy, legacyBase, err := s.importLegacyACL(ctx, c)
	if err != nil {
		return nil, err
	}
	if len(legacy) > 0 {
		if changes.ACL == nil {
			changes.ACL = legacy
		} else {
			maps.Copy(changes.ACL, legacy)
		}
	}
	src.freshInstall = firstAllowed && src.accepted == "" && legacyBase == ""
	pending, err := s.pendingRoles(ctx)
	if err != nil {
		return nil, err
	}
	newObjects := map[string]bool{}
	// A previous release may have an accepted catalog without source snapshots.
	// In that case materialize existing grants without promoting older roles.
	for name := range c.Definitions().Objects {
		if active := s.Snapshot(); active != nil {
			_, exists := active.ObjectACL(name)
			newObjects[name] = !exists
		} else if src.prior[metadata.GeneralRoleTemplatePath] != nil {
			// Every previously installed object has a materialized ACL in the accepted
			// source snapshot. This also detects objects shipped for the first time.
			newObjects[name] = src.prior[metadata.ObjectACLPath(name)] == nil
		} else if firstAllowed || src.prior != nil {
			file := "definition/objects/" + name + ".json"
			newObjects[name] = (src.observed[file] != nil || changes.Objects[name] != nil) && src.prior[file] == nil
		}
		if !newObjects[name] {
			delete(newObjects, name)
		}
	}
	onlyRoleACL := len(pending) > 0 && src.accepted == c.Digest() && legacyBase == "" && maps.EqualFunc(src.prior, src.observed, bytes.Equal)
	if onlyRoleACL {
		// A changed factory recipe can leave the pre-migration effective ACL
		// unchanged. Its migration must still invalidate the creating graph's receipt.
		baseline, err := previousRecipe(src.prior[metadata.GeneralRoleTemplatePath])
		if err != nil {
			return nil, err
		}
		shipped, err := metadata.ReadGeneralRoleTemplate(src.factory)
		if err != nil {
			return nil, err
		}
		// Compare semantic revisions, not the shape of the normalized
		// proposal. Re-encoding an unchanged document is not an edit.
		if src.database {
			if _, err := src.versionChanges(&changes); err != nil {
				return nil, err
			}
		}
		onlyRoleACL = baseline != nil && reflect.DeepEqual(*baseline, shipped) && changes.count() == 0 && c.HasFactoryGeneral()
		for key := range src.roles {
			if pending[key] == "" && src.prior[metadata.RoleDefinitionPath(key)] == nil {
				onlyRoleACL = false
			}
		}
	}
	if err := src.seedRoles(c, &changes, pending, newObjects, true); err != nil {
		return nil, err
	}
	acceptedFiles, err := src.versionChanges(&changes)
	if err != nil {
		return nil, err
	}
	files := changes.count() > 0
	if files {
		c, err = src.candidate(changes)
		if err != nil {
			return nil, err
		}
	}
	c = src.acceptedCatalog(c, acceptedFiles).WithInitializedRoles(pending, onlyRoleACL)
	base := legacyBase
	if files && base == "" {
		if s.db.Current == nil {
			return nil, errors.New("missing metadata publication reader")
		}
		base, err = s.db.Current(ctx)
		if err != nil {
			return nil, err
		}
	}
	if src.prior != nil && src.accepted != "" {
		if expected != "" && src.accepted != expected {
			return nil, metadata.ErrRevisionConflict
		}
		expected = src.accepted
	}
	if files || legacyBase != "" {
		if expected != "" && expected != base {
			s.activate(nil)
			return nil, metadata.ErrRevisionConflict
		}
		expected = base
	}
	stage := func() error { return src.stage(changes, base, c.Digest()) }
	if files && base != c.Digest() && !src.database {
		if err = stage(); err != nil {
			return nil, err
		}
	}
	if !files || src.database {
		if err := src.verifyObserved(); err != nil {
			return nil, err
		}
	}
	if err = s.db.Apply(ctx, c, firstAllowed, expected); err != nil {
		// A definitive rollback keeps the last accepted snapshot available.
		// Leave an uncertain journal for recovery after PostgreSQL becomes readable.
		accepted, readErr := s.committedAfterError(ctx)
		if files && base != c.Digest() && readErr == nil && accepted == base {
			if cleanup := s.recoverFiles(base); cleanup != nil {
				s.activate(nil)
				return nil, errors.Join(err, cleanup)
			}
		}
		if prior := s.Snapshot(); prior != nil && (readErr != nil || accepted != prior.Digest()) {
			s.activate(nil)
		}
		return nil, err
	}
	if files && !src.database {
		// With equal digests the receipt cannot distinguish rollback from
		// commit. Authorize and verify SQL first, then journal the file cleanup.
		if base == c.Digest() {
			if err = stage(); err != nil {
				s.activate(nil)
				return nil, err
			}
		}
		if err = s.recoverFiles(c.Digest()); err != nil {
			s.activate(nil)
			return nil, err
		}
	}
	// A crash between database commit and marker creation is safe: the database
	// already contains a receipt and its schema and factory rows must verify.
	if firstAllowed {
		if err = s.instance.MarkInstalled(); err != nil {
			return nil, err
		}
	}
	s.activate(c)
	if report != nil {
		for _, object := range slices.Sorted(maps.Keys(changes.Objects)) {
			original := src.observed["definition/objects/"+object+".json"]
			if !bytes.Contains(original, []byte("disabledCreateTargets")) {
				continue
			}
			doc, err := jsonutil.ParseObject(original)
			if err != nil {
				continue
			}
			_, retired := metadata.UpgradeCreationSettings(object, doc)
			for _, change := range retired {
				report(change)
			}
		}
	}
	return c, nil
}
