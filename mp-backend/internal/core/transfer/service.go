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

// ImportDefinitions keeps object and catalog identifiers in separate namespaces.
// The publisher validates both collections as one candidate.
type ImportDefinitions struct {
	Objects  map[string]json.RawMessage
	Catalogs map[string]json.RawMessage
}

func (d ImportDefinitions) empty() bool { return len(d.Objects)+len(d.Catalogs) == 0 }

// Include generated lists in the review and keep the preview identical to
// publication. Resolve names only after the imported captions are available.
func (d *ImportDefinitions) splitCatalogs(current *metadata.Catalog) error {
	if d.Catalogs == nil {
		d.Catalogs = map[string]json.RawMessage{}
	}
	return current.SplitInlineCatalogs(d.Objects, d.Catalogs)
}

// These ports handle current definitions and ordinary create commands.
// Only the reader of v1 knows about archive members or physical row names.
type Publisher interface {
	Snapshot() *metadata.Catalog
	PreviewImport(context.Context, string, ImportDefinitions) (*metadata.Catalog, error)
	SubmitImport(context.Context, access.Principal, string, ImportDefinitions, [][]records.Node, *records.ImportCheck) (string, error)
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
	var changes ImportDefinitions
	candidate := current
	if len(definitions) > 0 {
		if catalogs, exists := a.sections["catalogs"]; exists {
			definitions["catalogs"] = catalogs
		}
		changes, err = ConvertEntities(current, definitions)
		if err != nil {
			return Review{}, err
		}
		if !changes.empty() {
			if raw := a.sections["translations"]; raw != nil {
				definitions["translations"] = raw
				if err = translateObjects(current, changes.Objects, definitions, true); err != nil {
					return Review{}, err
				}
			}
			if err = changes.splitCatalogs(current); err != nil {
				return Review{}, err
			}
			candidate, err = publisher.PreviewImport(ctx, out.Revision, changes)
			if err != nil {
				return Review{}, err
			}
			out.Objects = slices.Sorted(maps.Keys(changes.Objects))
			out.Catalogs = slices.Sorted(maps.Keys(changes.Catalogs))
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
	if !changes.empty() {
		out.Revision, err = publisher.SubmitImport(ctx, p, out.Revision, changes, pages, nil)
	} else if len(pages) > 0 {
		err = repo.ImportRecords(ctx, p, out.Revision, pages, nil)
	}
	if err != nil {
		return Review{}, err
	}
	return out, nil
}
