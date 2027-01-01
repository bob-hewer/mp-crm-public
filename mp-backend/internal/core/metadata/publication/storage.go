// Package publication coordinates changes to CRM metadata and exposes only the
// catalog accepted by the database. Persistence and transport live in adapters.
package publication

import (
	"context"
	"encoding/json"
	"io/fs"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
)

// Acceptance supplies the database operations that atomically verify and accept
// a candidate, including the acting user's authority on administrative writes.
type Acceptance struct {
	Layers func(context.Context) (metadata.Layers, error)
	// Verify compares the candidate with the committed physical model without
	// publishing it. A compatible change returns ErrMigrationRequired.
	Verify                func(context.Context, *metadata.Catalog) error
	PublishSheetImport    func(context.Context, *metadata.Catalog, string, access.Principal, bulk.SheetJob) (jobs.Job, error)
	PublishRestore        func(context.Context, *metadata.Catalog, string, access.Principal, *transfer.RestorePlan, bool) error
	PublishImport         func(context.Context, *metadata.Catalog, string, access.Principal, [][]records.Node, *records.ImportCheck, transfer.ImportDefinitions) error
	Purge                 func(context.Context, *metadata.Catalog, string, metadata.PurgeTarget) error
	SchemaPlans           SchemaPlans
	PublishRoleCopy       func(context.Context, *metadata.Catalog, access.Principal, string, string, metadata.RoleCopy) error
	PublishRoleDefinition func(context.Context, *metadata.Catalog, string, access.Principal, string) error
	PendingRoleKeys       func(context.Context) (map[string]string, error)
	SourceFiles           func(context.Context) (string, map[string][]byte, error)
	// RoleKeys returns durable key → UUID identities, including archived roles.
	// The publisher reads them once per operation. Record reads use the accepted catalog.
	RoleKeys                 func(context.Context) (map[string]string, error)
	Apply                    func(context.Context, *metadata.Catalog, bool, string) error
	Current                  func(context.Context) (string, error)
	LegacyACL                func(context.Context) (map[string]metadata.ObjectACL, error)
	PublishFieldOption       func(context.Context, *metadata.Catalog, string, access.Principal, records.OptionRequest) error
	FieldHasValues           func(context.Context, *metadata.Catalog, string, string) (bool, error)
	PublishObjectDefinitions func(context.Context, *metadata.Catalog, string, access.Principal, ...metadata.RetypeConfirmation) error
	PublishObjectACL         func(context.Context, *metadata.Catalog, string, access.Principal, string) error
}

type Collection uint8

const (
	ObjectDefinitions Collection = iota
	ObjectPolicies
	FieldTypes
	AdminPolicies
	FilePolicies
	RoleDefinitions
	CatalogDefinitions
	MessageDefinitions
)

// Instance is the durable source and recovery boundary. ReadSources pins the
// same instance root for the whole callback. A nil FS selects factory defaults.
// Stage runs verify after capturing preimages and before exposing the journal.
type Instance interface {
	HasCustom() bool
	ReadSources(func(fs.FS) error) error
	PrepareSources() error
	ReadOverride(Collection, string) (json.RawMessage, error) // nil means absent
	NeedsInstall() (bool, error)
	MarkInstalled() error
	Pending() (bool, error)
	Stage(changes Changes, base, next string, verify func() error) error
	Recover(accepted string) error
}

// Changes contains replacement documents by source key. A present nil value
// removes an override and an absent key leaves the existing source alone.
type Changes struct {
	FieldTypes, Admin, Files, Roles map[string]json.RawMessage
	Objects                         map[string]json.RawMessage
	ACL                             map[string]json.RawMessage
	Catalogs, Messages              map[string]json.RawMessage
}

func readSources[T any](instance Instance, read func(fs.FS) (T, error)) (value T, err error) {
	err = instance.ReadSources(func(source fs.FS) error {
		var err error
		value, err = read(source)
		return err
	})
	return value, err
}
