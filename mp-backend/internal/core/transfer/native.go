package transfer

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"maps"
	"slices"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

const nativeFormat = "mpcrm.configuration"
const NativeMaxBytes = 16 << 20

// Package describes logical objects and writable inputs. The source server's
// private file paths, ACLs, database identities and revision headers stay there.
type Package struct {
	Settings map[string]ObjectSettings    `json:"settings,omitempty"`
	Messages map[string]map[string]string `json:"messages,omitempty"`
	Roles    map[string]PortableRole      `json:"roles,omitempty"`
	Format   string                       `json:"format"`
	Version  int                          `json:"version"`
	Objects  map[string]json.RawMessage   `json:"objects"`
	Catalogs map[string]json.RawMessage   `json:"catalogs,omitempty"`
	Records  []records.Node               `json:"records"`
}

type ExportRequest struct {
	IncludeMessages  bool                `json:"includeMessages,omitempty"`
	Mode             string              `json:"mode,omitempty"`
	Roles            []string            `json:"roles,omitempty"`
	IncludeResources bool                `json:"includeResources,omitempty"`
	Objects          []string            `json:"objects,omitempty"`
	Records          map[string][]string `json:"records,omitempty"`
}

type NativeImport struct {
	IncludeMessages *bool                 `json:"includeMessages,omitempty"`
	Roles           map[string]RoleChoice `json:"roles,omitempty"`
	Choices         Choices               `json:"choices"`
	Package         Package               `json:"package"`
	Objects         []string              `json:"objects,omitempty"`
	Records         []string              `json:"records,omitempty"`
	Decisions       map[string]string     `json:"decisions,omitempty"`
	Replacements    map[string]string     `json:"replacements,omitempty"`
	KeepExisting    []string              `json:"keepExisting,omitempty"`
	Digest          string                `json:"digest,omitempty"`
}

type Conflict struct {
	Object string `json:"object"`
	Path   string `json:"path,omitempty"`
	Code   string `json:"code"`
}

type NativeReview struct {
	Differences     []Difference                        `json:"differences,omitempty"`
	Losses          *Losses                             `json:"losses,omitempty"`
	Settings        []string                            `json:"settings,omitempty"`
	CreationChanges []metadata.CreationChange           `json:"creationChanges,omitempty"`
	Revision        string                              `json:"revision"`
	Digest          string                              `json:"digest,omitempty"`
	Objects         []string                            `json:"objects"`
	Catalogs        []string                            `json:"catalogs,omitempty"`
	Dependencies    map[string][]string                 `json:"dependencies"`
	External        map[string]string                   `json:"external"`
	Conflicts       []Conflict                          `json:"conflicts"`
	Records         int                                 `json:"records"`
	Matches         map[string][]records.DuplicateMatch `json:"matches"`
}

type NativeRepository interface {
	Repository
	ExportSelection(context.Context, access.Principal, string, map[string][]string) (map[string][]records.Row, error)
	ImportMatches(context.Context, access.Principal, string, []records.Node) (map[string][]records.DuplicateMatch, error)
	ImportPeers(context.Context, access.Principal, string, *metadata.Catalog, []records.Node) (map[string][]records.DuplicateMatch, error)
}

func Export(ctx context.Context, p access.Principal, request ExportRequest, publisher Publisher, repo NativeRepository) (Package, error) {
	current := publisher.Snapshot()
	if current == nil {
		return Package{}, records.ErrUnavailable
	}
	if !request.IncludeMessages && len(request.Objects)+len(request.Records) == 0 && (len(request.Roles) == 0 || !request.IncludeResources) || len(request.Objects) > records.MaxRequestRecords {
		return Package{}, records.ErrInvalid
	}
	ids := map[string]bool{}
	for object, list := range request.Records {
		if !current.InstanceObject(object) || len(list) == 0 {
			return Package{}, records.ErrInvalid
		}
		for _, id := range list {
			if ids[id] || !records.ValidID(id) || len(ids) >= records.MaxRequestRecords {
				return Package{}, records.ErrInvalid
			}
			ids[id] = true
		}
	}
	// This check also pins the live administrator for a schema-only export.
	rows, err := repo.ExportSelection(ctx, p, current.Digest(), request.Records)
	if err != nil {
		return Package{}, err
	}
	pack := Package{Format: nativeFormat, Version: 1, Objects: map[string]json.RawMessage{}, Records: []records.Node{}}
	files := current.SourceFiles()
	var catalogs map[string]metadata.OptionCatalog
	keys := slices.Clone(request.Objects)
	if request.Mode == "selective" {
		selected := map[string]bool{}
		for _, key := range keys {
			if selected[key] {
				return Package{}, records.ErrInvalid
			}
			selected[key] = true
		}
		for i := 0; i < len(keys); i++ {
			if len(keys) > records.MaxRequestRecords {
				return Package{}, records.ErrInvalid
			}
			fields, _ := current.RecordFields(keys[i])
			for _, field := range fields {
				for _, related := range current.RelationTargets(keys[i], field) {
					if !selected[related] && current.InstanceObject(related) {
						selected[related] = true
						keys = append(keys, related)
					}
				}
			}
		}
		store, ok := repo.(SettingsRepository)
		if !ok {
			return Package{}, records.ErrUnavailable
		}
		pack.Settings, err = store.TransferSettings(ctx, p, current.Digest(), keys)
		if err != nil {
			return Package{}, err
		}
		for object, settings := range pack.Settings {
			for _, f := range settings.Workflows {
				if err := f.Validate(object); err != nil {
					return Package{}, err
				}
			}
		}
	}
	if request.IncludeMessages {
		pack.Messages = current.MessageOverrides()
		if len(pack.Messages)+len(request.Objects)+len(request.Records) == 0 && (len(request.Roles) == 0 || !request.IncludeResources) {
			return Package{}, &records.FieldError{Path: "/includeMessages", Code: "empty_messages"}
		}
	}
	for _, key := range keys {
		if (!current.InstanceObject(key) && request.Mode != "selective") || !current.ObjectAccess(key).Open {
			return Package{}, metadata.ErrChangeForbidden
		}
		if pack.Objects[key] != nil {
			return Package{}, records.ErrInvalid
		}
		doc, err := sourceObject(current, files, key)
		if err != nil {
			return Package{}, err
		}
		raw, err := json.Marshal(doc)
		if err != nil {
			return Package{}, err
		}
		pack.Objects[key] = raw
		fields, _ := doc["fields"].(map[string]any)
		var referenced []string
		for _, field := range fields {
			referenced = append(referenced, fieldCatalogID(field))
		}
		if request.Mode == "selective" {
			// Factory fields need not occur in the installation's object
			// delta. An edited list has a separate source of its own.
			names, _ := current.RecordFields(key)
			for _, field := range names {
				if id := current.OptionSource(key, field); current.IsFactoryCatalog(id) && current.FactoryCatalogEditable(id) {
					referenced = append(referenced, id)
				}
			}
		}
		for _, id := range referenced {
			// A local priority override must participate in the ordinary
			// conflict check even though the destination has the same UUID.
			if id == "" || pack.Catalogs[id] != nil || current.IsFactoryCatalog(id) && files[metadata.CatalogDirectory+"/"+id+".json"] == nil {
				continue
			}
			if catalogs == nil {
				catalogs = current.Definitions().OptionCatalogs
				pack.Catalogs = map[string]json.RawMessage{}
			}
			catalog, ok := catalogs[id]
			if !ok {
				return Package{}, records.ErrUnavailable
			}
			pack.Catalogs[id] = entityJSON(catalog)
		}
	}
	for _, object := range slices.Sorted(maps.Keys(request.Records)) {
		if len(rows[object]) != len(request.Records[object]) {
			return Package{}, records.ErrNotFound
		}
		for _, row := range rows[object] {
			node, err := portableRow(current, p, object, row)
			if err != nil {
				return Package{}, err
			}
			pack.Records = append(pack.Records, node)
		}
	}
	if err := pack.exportRoles(ctx, p, repo, current, request); err != nil {
		return Package{}, err
	}
	if raw, err := json.Marshal(pack); err != nil || len(raw) > NativeMaxBytes {
		return Package{}, records.ErrInvalid
	}
	return pack, nil
}

// Either selector switches to an explicit subset, including an empty list.
// A missing selector then means no members of that kind.
func (in NativeImport) selected() (map[string]json.RawMessage, []records.Node, error) {
	pack := in.Package
	if pack.Format != nativeFormat {
		return nil, nil, &records.FieldError{Path: "/format", Code: "invalid_package_value"}
	}
	if pack.Version != 1 || len(pack.Objects) > records.MaxRequestRecords || len(pack.Records) > records.MaxRequestRecords {
		return nil, nil, records.ErrInvalid
	}
	objects := map[string]json.RawMessage{}
	ids := map[string]bool{}
	all := in.Objects == nil && in.Records == nil
	if all {
		objects = pack.Objects
	} else {
		for _, key := range in.Objects {
			if pack.Objects[key] == nil || objects[key] != nil {
				return nil, nil, &records.FieldError{Path: "/objects", Code: "incompatible_mapping"}
			}
			objects[key] = pack.Objects[key]
		}
		for _, id := range in.Records {
			if ids[id] {
				return nil, nil, &records.FieldError{Path: "/records", Code: "incompatible_mapping"}
			}
			ids[id] = true
		}
	}
	rows := []records.Node{}
	seen := map[string]bool{}
	for _, row := range pack.Records {
		if !records.ValidID(row.ID) || seen[row.ID] || !metadata.ValidObjectKey(row.Object) || row.Values == nil || row.Version != 0 {
			return nil, nil, records.ErrInvalid
		}
		seen[row.ID] = true
		if all || ids[row.ID] {
			rows = append(rows, row)
			delete(ids, row.ID)
		}
	}
	if len(ids) > 0 || len(rows)+len(objects) == 0 && len(pack.Roles) == 0 && len(pack.Messages) == 0 {
		return nil, nil, &records.FieldError{Path: "/records", Code: "incompatible_mapping"}
	}
	return objects, rows, nil
}

func (in NativeImport) Process(ctx context.Context, p access.Principal, publisher Publisher, repo NativeRepository) (NativeReview, error) {
	var empty NativeReview
	c := publisher.Snapshot()
	if c == nil {
		return empty, records.ErrUnavailable
	}
	objects, rows, err := in.selected()
	if err != nil {
		return empty, err
	}
	out := NativeReview{Revision: c.Digest(), Objects: []string{}, Conflicts: []Conflict{}, Dependencies: map[string][]string{}, External: map[string]string{}, Matches: map[string][]records.DuplicateMatch{}}
	changes, err := out.mergeSelected(c, objects, in.KeepExisting, in.Package.Catalogs, in.Choices)
	if err != nil {
		return empty, err
	}
	if len(out.Conflicts) > 0 {
		return in.unresolved(out)
	}
	if err = in.messages(c, &changes, &out); err != nil {
		return empty, err
	}
	candidate := c
	if !changes.empty() {
		if err = changes.splitCatalogs(c); err != nil {
			return empty, err
		}
		candidate, err = publisher.PreviewImport(ctx, out.Revision, changes)
		if err != nil {
			// Do not expose compiler messages, file paths or unrelated objects.
			if errors.Is(err, metadata.ErrInvalidChange) {
				if issue, ok := metadata.ObjectChangeIssue(err); ok && objects[issue.Object] != nil {
					return empty, &records.FieldError{Object: issue.Object, Field: issue.Field, Path: issue.Path, Code: issue.Code, Params: issue.Params}
				}
			}
			return empty, err
		}
		if candidate.Digest() == out.Revision {
			changes = ImportDefinitions{}
		} else {
			out.Objects = slices.Sorted(maps.Keys(changes.Objects))
			out.Catalogs = slices.Sorted(maps.Keys(changes.Catalogs))
		}
	}
	changes.Roles, err = in.roleChanges(ctx, p, repo, candidate, objects, &out)
	if err != nil {
		return empty, err
	}
	if len(changes.Roles) > 0 {
		candidate, err = publisher.PreviewImport(ctx, out.Revision, changes)
		if err != nil {
			return empty, err
		}
	}
	changes.Settings, err = in.settings(ctx, p, repo, candidate, objects, &out)
	if err != nil {
		return empty, err
	}
	importedRows, external, err := in.resolve(candidate, rows, &out)
	if err != nil {
		return empty, err
	}
	check := &records.ImportCheck{}
	for _, row := range rows {
		check.Rows = append(check.Rows, importedRows[row.ID].node)
	}
	check.Matches, err = repo.ImportMatches(ctx, p, out.Revision, check.Rows)
	if err != nil {
		return empty, err
	}
	resolved, err := in.reconcileRows(ctx, p, repo, candidate, check, importedRows, &out)
	if err != nil {
		return empty, err
	}
	// A repeated source identity can also be the UUID of an existing
	// record. Only compare rows still destined for creation to one another.
	var inserting []records.Node
	for _, row := range check.Rows {
		if resolved[row.ID] {
			continue
		}
		hits := check.Matches[row.ID]
		if len(hits) > 0 {
			out.Matches[row.ID] = hits
		}
		if !slices.ContainsFunc(hits, func(h records.DuplicateMatch) bool { return h.ID == in.Decisions[row.ID] }) {
			inserting = append(inserting, row)
		}
	}
	if len(inserting) > 1 {
		peers, err := repo.ImportPeers(ctx, p, out.Revision, candidate, inserting)
		if err != nil {
			return empty, err
		}
		for id, hits := range peers {
			// Keep the receipt of database matches separate for the
			// transaction's final check against concurrent edits.
			out.Matches[id] = slices.Concat(out.Matches[id], hits)
		}
	}
	for id := range in.Decisions {
		if len(out.Matches[id]) == 0 {
			return empty, records.ErrConflict
		}
	}
	for _, row := range rows {
		hits := out.Matches[row.ID]
		if len(hits) == 0 {
			continue
		}
		choice := in.Decisions[row.ID]
		switch {
		case choice == "":
			out.Conflicts = append(out.Conflicts, Conflict{row.Object, "/records/" + row.ID, "duplicate"})
		case choice == "create":
			if slices.ContainsFunc(hits, func(h records.DuplicateMatch) bool { return h.Unique }) {
				out.Conflicts = append(out.Conflicts, Conflict{row.Object, "/records/" + row.ID, "unique_conflict"})
			}
		default:
			if !slices.ContainsFunc(hits, func(h records.DuplicateMatch) bool {
				if h.ID != choice {
					return false
				}
				// A package peer must itself be inserted. Never follow
				// a chain of choices through another missing source row.
				return h.Version > 0 || in.Decisions[choice] == "" || in.Decisions[choice] == "create"
			}) {
				return empty, records.ErrConflict
			}
			delete(importedRows, row.ID)
		}
	}
	out.Records = len(importedRows)
	if len(out.Conflicts) > 0 {
		return in.unresolved(out)
	}
	pages, err := orderRows(importedRows)
	if err != nil {
		return empty, err
	}
	if err = repo.InspectImport(ctx, p, out.Revision, candidate, pages, external); err != nil {
		if len(external) > 0 && errors.Is(err, records.ErrNotFound) {
			out.Conflicts = append(out.Conflicts, Conflict{Path: "/external", Code: "missing_reference"})
			return in.unresolved(out)
		}
		return empty, err
	}
	confirm := in.Digest
	in.Digest = ""
	// The actor and all observed match versions belong to this exact selection.
	// ImportMatches is repeated inside the committing transaction.
	// Workflow revisions are local preconditions, excluded from the
	// portable payload. Bind them to this confirmation separately.
	versions := map[string][2]int64{}
	for object, settings := range changes.Settings {
		for key, flow := range settings.Workflows {
			versions[object+"/"+key] = [2]int64{flow.Revision, flow.Active}
		}
	}
	raw, err := json.Marshal([]any{p.SubjectID, in, out, changes.Settings, versions, check.Matches})
	if err != nil {
		return empty, err
	}
	digest := sha256.Sum256(raw)
	out.Digest = hex.EncodeToString(digest[:])
	if confirm == "" {
		return out, nil
	}
	if confirm != out.Digest {
		return empty, records.ErrConflict
	}
	if !changes.empty() {
		out.Revision, err = publisher.SubmitImport(ctx, p, out.Revision, changes, pages, check)
	} else {
		err = repo.ImportRecords(ctx, p, out.Revision, pages, check)
	}
	if err != nil {
		return empty, err
	}
	out.Digest = ""
	return out, nil
}

func (in NativeImport) unresolved(out NativeReview) (NativeReview, error) {
	if in.Digest != "" {
		return NativeReview{}, records.ErrConflict
	}
	return out, nil
}
