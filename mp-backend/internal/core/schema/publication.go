package schema

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/pipelines"
	"mpcrm/internal/core/records"
)

// Publication is one physical model and its canonical metadata receipt. The
// executor checks Expected and runs CheckTransition against the accepted
// definition while holding the migration lock.
type Publication struct {
	Model           Model
	Definition      []byte
	Expected        string
	CheckTransition func(previous, next []byte) error
	PrepareColumns  func(previous Model, definition []byte, next Model) ([]ColumnRename, error)
}

// Executor applies one publication and returns its committed digest.
type Executor func(context.Context, Publication) (string, error)

// Publish projects, validates and submits an immutable catalog through the
// migration executor. Only the executor can confirm the committed digest.
func Publish(ctx context.Context, c *metadata.Catalog, expected string, execute Executor, confirmations ...metadata.RetypeConfirmation) error {
	if c == nil {
		return fmt.Errorf("%w: missing catalog", metadata.ErrInvalidChange)
	}
	if execute == nil {
		return errors.New("missing schema migration executor")
	}
	if _, err := records.CompileDefaults(c); err != nil {
		return fmt.Errorf("%w: %w", metadata.ErrInvalidChange, err)
	}
	if _, err := expressions.CompileRules(c); err != nil {
		return fmt.Errorf("%w: %w", metadata.ErrInvalidChange, err)
	}
	definitions := c.Definitions()
	if _, err := expressions.CompileColumns(c, definitions, records.KanbanCapabilities{EntryConditions: true, ExitConditions: true, EntryAutomations: true, EntryRequired: true, ExitRequired: true, ExitAutomations: true, Transitions: true}); err != nil {
		return fmt.Errorf("%w: %w", metadata.ErrInvalidChange, err)
	}
	if _, err := pipelines.Compile(c, definitions); err != nil {
		return fmt.Errorf("%w: %w", metadata.ErrInvalidChange, err)
	}
	model, err := project(c, definitions)
	if err == nil {
		err = model.Validate()
	}
	if err != nil {
		return fmt.Errorf("%w: %w", metadata.ErrInvalidChange, err)
	}
	definition, err := json.Marshal(definitions)
	if err != nil {
		return fmt.Errorf("%w: %w", metadata.ErrInvalidChange, err)
	}
	digest, err := execute(ctx, Publication{
		Model: model, Definition: definition, Expected: expected,
		CheckTransition: checkCatalogChange,
		PrepareColumns: func(previous Model, prior []byte, next Model) ([]ColumnRename, error) {
			return prepareColumns(previous, prior, next, c, expected, confirmations)
		},
	})
	if err != nil {
		return err
	}
	if digest != c.Digest() {
		return errors.New("migration executor confirmed an unexpected schema digest")
	}
	return nil
}

func checkCatalogChange(previous, next []byte) error {
	if err := CheckTransition(previous, next); err != nil {
		// A stored definition from an unsupported version is an installation failure.
		if _, storedErr := metadata.DecodeDefinitions(previous); storedErr != nil {
			return fmt.Errorf("unreadable accepted catalog: %w", storedErr)
		}
		return fmt.Errorf("%w: %w", metadata.ErrInvalidChange, err)
	}
	return nil
}
