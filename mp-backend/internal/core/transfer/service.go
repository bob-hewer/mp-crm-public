package transfer

import (
	"context"
	"encoding/json"
	"maps"
	"slices"
	"strings"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// These ports handle current definitions and ordinary create commands.
// Only the reader of v1 knows about archive members or physical row names.
type Publisher interface {
	Snapshot() *metadata.Catalog
	PreviewObjects(context.Context, string, map[string]json.RawMessage) (*metadata.Catalog, error)
	SubmitImport(context.Context, access.Principal, string, map[string]json.RawMessage, [][]records.Node, *records.ImportCheck) (string, error)
}
type Repository interface {
	InspectImport(context.Context, access.Principal, string, *metadata.Catalog, [][]records.Node, []records.Ref) error
	ImportRecords(context.Context, access.Principal, string, [][]records.Node, *records.ImportCheck) error
}

func (a *Archive) Process(ctx context.Context, p access.Principal, choice Selection, confirm string, publisher Publisher, repo Repository) (Review, error) {
	current := publisher.Snapshot()
	out, selected, err := a.Select(current, p.SubjectID, choice, confirm)
	if err != nil {
		return Review{}, err
	}
	if choice.Restore {
		return a.restore(ctx, p, publisher, repo, out, confirm != "")
	}
	definitions := map[string][]byte{}
	for key, data := range selected {
		if strings.HasPrefix(key, "entity:") {
			definitions[key] = data
		}
	}
	changes := map[string]json.RawMessage{}
	candidate := current
	if len(definitions) > 0 {
		if catalogs, exists := a.sections["catalogs"]; exists {
			definitions["catalogs"] = catalogs
		}
		changes, err = ConvertEntities(current, definitions)
		if err != nil {
			return Review{}, err
		}
		if len(changes) > 0 {
			candidate, err = publisher.PreviewObjects(ctx, out.Revision, changes)
			if err != nil {
				return Review{}, err
			}
			out.Objects = slices.Sorted(maps.Keys(changes))
		}
	}
	pages, external, err := a.rows(candidate, selected, choice.Replacements)
	if err != nil {
		return Review{}, err
	}
	for _, page := range pages {
		out.Records += len(page)
	}
	if err := repo.InspectImport(ctx, p, out.Revision, candidate, pages, external); err != nil {
		return Review{}, err
	}
	if confirm == "" {
		return out, nil
	}
	if len(changes) > 0 {
		out.Revision, err = publisher.SubmitImport(ctx, p, out.Revision, changes, pages, nil)
	} else if len(pages) > 0 {
		err = repo.ImportRecords(ctx, p, out.Revision, pages, nil)
	}
	if err != nil {
		return Review{}, err
	}
	return out, nil
}
