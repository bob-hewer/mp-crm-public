package web

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"log"
	"mime"
	"net/http"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/diagnostics"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/messages"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	"mpcrm/internal/utils/jsonutil"
)

// Metadata supplies the manager's filtered view and commits a batch against the
// revision the administrator saw. GET must never stage or publish a change.
type Metadata interface {
	View(context.Context) (metadata.ManagerView, error)
	SubmitAs(ctx context.Context, actor iam.Principal, expectedRevision string, objects map[string]json.RawMessage, retypes ...metadata.RetypeConfirmation) (string, error)
}

type metadataPreviewer interface {
	Snapshot() *metadata.Catalog
	PreviewObjects(context.Context, string, map[string]json.RawMessage) (*metadata.Catalog, error)
}

type metadataCatalogEditor interface {
	PreviewObjectCatalogs(context.Context, string, map[string]json.RawMessage, map[string]json.RawMessage) (*metadata.Catalog, error)
	SubmitObjectCatalogsAs(context.Context, iam.Principal, string, map[string]json.RawMessage, map[string]json.RawMessage, ...metadata.RetypeConfirmation) (string, error)
}

type backgroundMetadata interface {
	QueueAs(context.Context, iam.Principal, string, map[string]json.RawMessage) (jobs.Job, error)
}

func (rt *Router) adminMetadata(w http.ResponseWriter, r *http.Request) {
	_, session, err := rt.lookupSession(r)
	if err != nil {
		iamError(w, err)
		return
	}
	if r.Method != http.MethodGet && !csrfOK(r, session.CSRFToken) {
		reject(w, 403, "invalid_csrf")
		return
	}
	if rt.canAccessResource == nil {
		reject(w, 503, "metadata_unavailable")
		return
	}
	resource := "metadata"
	switch r.URL.Path {
	case "/admin/metadata/catalogs":
		resource = "catalogs"
	case "/admin/metadata/localization":
		resource = "localization"
	}
	can := func(section, action string) (bool, error) {
		return rt.canAccessResource(r.Context(), session.Principal, "admin", section, action)
	}
	permitted, err := can(resource, settingsAction(r.Method))
	if err != nil {
		reject(w, 503, "metadata_unavailable")
		return
	}
	if !permitted {
		reject(w, 403, "metadata_forbidden")
		return
	}
	if rt.metadataProvider == nil {
		reject(w, 503, "metadata_unavailable")
		return
	}

	// Only the manager needs edit hints. Record projections never resolve
	// administrator status separately for each field or each row.
	var admin bool
	if (r.Method == http.MethodGet || r.URL.Path == "/admin/metadata/preview") && rt.isAdministrator != nil {
		admin, err = rt.isAdministrator(r.Context(), session.Principal)
		if err != nil {
			reject(w, 503, "metadata_unavailable")
			return
		}
	}
	restrict := func(view *metadata.ManagerView) bool {
		if admin {
			return true
		}
		catalogs, translations := resource == "catalogs", resource == "localization"
		if resource == "metadata" {
			catalogs, err = can("catalogs", "read")
			if err == nil {
				translations, err = can("localization", "read")
			}
			if err == nil && catalogs {
				var editable bool
				editable, err = can("catalogs", "update")
				if !editable {
					for id, list := range view.OptionCatalogs {
						list.ReadOnly = true
						view.OptionCatalogs[id] = list
					}
				}
			}
			if err != nil {
				reject(w, 503, "metadata_unavailable")
				return false
			}
		}
		view.RestrictSections(resource, catalogs, translations)
		return true
	}
	if r.Method == http.MethodGet {
		view, err := rt.metadataProvider.View(r.Context())
		if err != nil {
			metadataError(w, err, nil)
			return
		}
		if !validMetadataRevision(view.Revision) {
			reject(w, 503, "metadata_unavailable")
			return
		}
		if !restrict(&view) {
			return
		}
		reply(w, http.StatusOK, view)
		return
	}
	if r.Method == http.MethodPut {
		if resource == "localization" {
			rt.saveTranslations(w, r, session.Principal)
			return
		}
		rt.saveOptionCatalog(w, r, session.Principal)
		return
	}
	change, ok := readMetadataChange(w, r)
	if !ok {
		return
	}
	if len(change.catalogOptions) != 0 {
		if allowed, err := can("catalogs", "update"); err != nil {
			reject(w, 503, "metadata_unavailable")
			return
		} else if !allowed {
			reject(w, 403, "metadata_forbidden")
			return
		}
	}
	editor, editable := rt.metadataProvider.(metadataCatalogEditor)
	if len(change.catalogOptions) != 0 && !editable {
		reject(w, 503, "metadata_unavailable")
		return
	}
	if r.URL.Path == "/admin/metadata/preview" {
		if change.background || len(change.retypes) != 0 || r.URL.RawQuery != "" {
			reject(w, 400, "invalid_metadata_request")
			return
		}
		provider, ok := rt.metadataProvider.(metadataPreviewer)
		if !ok {
			reject(w, 503, "metadata_unavailable")
			return
		}
		allowed, err := rt.canAccessResource(r.Context(), session.Principal, "admin", "metadata", "read")
		if err != nil {
			reject(w, 503, "metadata_unavailable")
			return
		}
		if !allowed {
			reject(w, 403, "metadata_forbidden")
			return
		}
		var candidate *metadata.Catalog
		if len(change.catalogOptions) != 0 {
			candidate, err = editor.PreviewObjectCatalogs(r.Context(), change.revision, change.objects, change.catalogOptions)
		} else {
			candidate, err = provider.PreviewObjects(r.Context(), change.revision, change.objects)
		}
		if err != nil {
			rt.metadataChangeError(w, r, session.Principal, err, change.objects)
			return
		}
		if !admin {
			active := provider.Snapshot()
			if active == nil || active.Digest() != change.revision {
				reject(w, 409, "metadata_revision_conflict")
				return
			}
			for _, section := range candidate.ChangedSettings(active) {
				if allowed, err := can(section, "update"); err != nil {
					reject(w, 503, "metadata_unavailable")
					return
				} else if !allowed {
					reject(w, 403, "metadata_forbidden")
					return
				}
			}
			if !candidate.HasSameAdminSettings(active) {
				reject(w, 403, "metadata_forbidden")
				return
			}
		}
		// Project through the manager's protection rules. Neither raw source
		// documents nor unrelated objects belong in the preview.
		objects := make([]metadata.ManagerObjectView, 0, len(change.objects))
		view := candidate.ManagerView()
		if !restrict(&view) {
			return
		}
		for _, item := range view.Objects {
			if _, selected := change.objects[item.Key]; selected {
				objects = append(objects, item)
			}
		}
		reply(w, 200, struct {
			Revision  string                       `json:"revision"`
			Candidate string                       `json:"candidate"`
			Objects   []metadata.ManagerObjectView `json:"objects"`
		}{change.revision, candidate.Digest(), objects})
		return
	}
	if change.background {
		provider, ok := rt.metadataProvider.(backgroundMetadata)
		if !ok || rt.jobs.Repository == nil {
			reject(w, 503, "metadata_unavailable")
			return
		}
		job, err := provider.QueueAs(r.Context(), session.Principal, change.revision, change.objects)
		if err != nil {
			rt.metadataChangeError(w, r, session.Principal, err, change.objects)
			return
		}
		rt.jobAccepted(w, r, session.Principal, job)
		return
	}
	var revision string
	if len(change.catalogOptions) != 0 {
		revision, err = editor.SubmitObjectCatalogsAs(r.Context(), session.Principal, change.revision, change.objects, change.catalogOptions, change.retypes...)
	} else {
		revision, err = rt.metadataProvider.SubmitAs(r.Context(), session.Principal, change.revision, change.objects, change.retypes...)
	}
	if err != nil {
		rt.metadataChangeError(w, r, session.Principal, err, change.objects)
		return
	}
	if !validMetadataRevision(revision) {
		reject(w, 503, "metadata_unavailable")
		return
	}
	reply(w, http.StatusOK, struct {
		Revision string `json:"revision"`
	}{revision})
}

func (rt *Router) saveTranslations(w http.ResponseWriter, r *http.Request, principal iam.Principal) {
	provider, ok := rt.metadataProvider.(metadataPreviewer)
	if !ok {
		reject(w, 503, "metadata_unavailable")
		return
	}
	var raw json.RawMessage
	if !decodeLimitedBody(w, r, &raw, "invalid_metadata_request", maxMetadataChangeBytes) {
		return
	}
	body, err := jsonutil.ParseObject(raw)
	revision, _ := body["revision"].(string)
	if err != nil || r.URL.RawQuery != "" || !validMetadataRevision(revision) {
		reject(w, 400, "invalid_metadata_request")
		return
	}
	active := provider.Snapshot()
	if active == nil || active.Digest() != revision {
		reject(w, 409, "metadata_revision_conflict")
		return
	}
	batch, modern := body["objects"].(map[string]any)
	if !modern {
		object, _ := body["object"].(string)
		batch = map[string]any{object: body["translations"]}
	}
	if modern && len(body) != 4 || !modern && len(body) != 3 {
		reject(w, 400, "invalid_metadata_request")
		return
	}
	objects := map[string]json.RawMessage{}
	for object, value := range batch {
		captions, ok := value.(map[string]any)
		if !metadata.ValidObjectKey(object) || !ok {
			reject(w, 400, "invalid_metadata_request")
			return
		}
		doc, err := active.TranslationDocument(object, captions)
		if err != nil {
			metadataError(w, err, nil)
			return
		}
		objects[object] = doc
	}
	var published string
	if modern {
		locale, _ := body["locale"].(string)
		messages, ok := body["messages"].(map[string]any)
		if !ok || !metadata.MessageLocale(locale) {
			reject(w, 400, "invalid_metadata_request")
			return
		}
		overrides := map[string]string{}
		for key, value := range messages {
			text, ok := value.(string)
			if !ok {
				reject(w, 400, "invalid_metadata_request")
				return
			}
			overrides[key] = text
		}
		editor, ok := rt.metadataProvider.(translationPublisher)
		if !ok {
			reject(w, 503, "metadata_unavailable")
			return
		}
		published, err = editor.SubmitTranslationsAs(r.Context(), principal, revision, objects, locale, overrides)
	} else {
		published, err = rt.metadataProvider.SubmitAs(r.Context(), principal, revision, objects)
	}
	if err != nil {
		rt.metadataChangeError(w, r, principal, err, objects)
		return
	}
	if !validMetadataRevision(published) {
		reject(w, 503, "metadata_unavailable")
		return
	}
	reply(w, http.StatusOK, map[string]string{"revision": published})
}

type translationPublisher interface {
	SubmitTranslationsAs(context.Context, iam.Principal, string, map[string]json.RawMessage, string, map[string]string) (string, error)
}
type catalogPublisher interface {
	SubmitCatalogAs(context.Context, iam.Principal, string, string, json.RawMessage) (string, error)
}

func (rt *Router) saveOptionCatalog(w http.ResponseWriter, r *http.Request, principal iam.Principal) {
	provider, ok := rt.metadataProvider.(catalogPublisher)
	if !ok {
		reject(w, 503, "metadata_unavailable")
		return
	}
	var raw json.RawMessage
	if !decodeLimitedBody(w, r, &raw, "invalid_metadata_request", maxMetadataChangeBytes) {
		return
	}
	body, err := jsonutil.ParseObject(raw)
	revision, _ := body["revision"].(string)
	id, _ := body["id"].(string)
	key, hasKey := body["key"].(string)
	names, hasNames := body["names"].(map[string]any)
	name, _ := body["name"].(string)
	items, ok := body["options"].([]any)
	if hasKey {
		delete(body, "key")
	}
	if hasNames {
		delete(body, "names")
	}
	if err != nil || r.URL.RawQuery != "" || len(body) != 4 || !validMetadataRevision(revision) || !metadata.ValidCatalogID(id) ||
		key != "" && !metadata.ValidCatalogKey(key) || name == "" || !ok {
		reject(w, 400, "invalid_metadata_request")
		return
	}
	doc := map[string]any{"name": name, "options": items}
	if key != "" {
		doc["key"] = key
	}
	if hasNames {
		doc["names"] = names
	}
	input, err := json.Marshal(doc)
	if err != nil {
		reject(w, 400, "invalid_metadata_request")
		return
	}
	published, err := provider.SubmitCatalogAs(r.Context(), principal, revision, id, input)
	if err != nil {
		metadataError(w, err, nil)
		return
	}
	if !validMetadataRevision(published) {
		reject(w, 503, "metadata_unavailable")
		return
	}
	reply(w, http.StatusOK, map[string]string{"revision": published})
}

func settingsAction(method string) string {
	if method == http.MethodGet {
		return "read"
	}
	return "update"
}

func metadataError(w http.ResponseWriter, err error, submitted map[string]json.RawMessage) {
	writeMetadataError(w, err, submitted, nil)
}

func (rt *Router) metadataChangeError(w http.ResponseWriter, r *http.Request, p iam.Principal, err error, submitted map[string]json.RawMessage) {
	writeMetadataError(w, err, submitted, func() bool {
		allowed, err := rt.canAccessResource(r.Context(), p, "admin", "automations", "read")
		return err == nil && allowed
	})
}

func writeMetadataError(w http.ResponseWriter, err error, submitted map[string]json.RawMessage, canReadWorkflows func() bool) {
	switch {
	case errors.Is(err, metadata.ErrInvalidChange):
		const code = "invalid_metadata_change"
		event := diagnostics.Event{EventID: records.NewID(), Action: "metadata", Code: code}
		var issues []metadata.ChangeIssue
		for _, source := range diagnostics.Collect[*metadata.SourceFileError](err) {
			issue, ok := metadata.ObjectChangeIssue(source)
			if _, included := submitted[issue.Object]; !ok || !included {
				continue
			}
			// Both the inline issue and the diagnostic must use the same
			// authorized details. An inaccessible workflow can still block deletion.
			if issue.Code == "archive_dependency" && issue.Params["kind"] == "workflow" && (canReadWorkflows == nil || !canReadWorkflows()) {
				issue.Params = map[string]any{"kind": "workflow", "location": ""}
			}
			issues = append(issues, issue)
			event.Reasons = append(event.Reasons, diagnostics.Reason{
				Code: issue.Code, Severity: "error", Target: messages.TargetRef{Scope: "metadata", ObjectKey: issue.Object, Path: issue.Address()},
				Message: messages.MessageRef{Key: issue.Code, Params: issue.Params},
			})
		}
		if len(issues) == 0 {
			event.Reasons = append(event.Reasons, diagnostics.Reason{Code: code, Severity: "error", Target: messages.TargetRef{Scope: "metadata", Path: []string{}}, Message: messages.MessageRef{Key: code}})
		}
		recordhttp.LogDiagnostic(log.Default(), "metadata validation: request=%s reasons=%d", event.EventID, len(event.Reasons))
		w.Header().Set(recordhttp.EventHeader, event.EventID)
		reply(w, http.StatusBadRequest, struct {
			Error      string                 `json:"error"`
			Issues     []metadata.ChangeIssue `json:"issues,omitempty"`
			Diagnostic diagnostics.Event      `json:"diagnostic"`
		}{Error: code, Issues: issues, Diagnostic: event})
	case errors.Is(err, metadata.ErrChangeForbidden), errors.Is(err, records.ErrForbidden):
		reject(w, 403, "metadata_forbidden")
	case errors.Is(err, metadata.ErrRevisionConflict):
		reject(w, 409, "metadata_revision_conflict")
	default:
		reject(w, 503, "metadata_unavailable")
	}
}

func validMetadataRevision(s string) bool {
	if len(s) != 2*sha256.Size {
		return false
	}
	for _, r := range s {
		if !(r >= '0' && r <= '9' || r >= 'a' && r <= 'f') {
			return false
		}
	}
	return true
}

const maxMetadataChangeBytes = 1 << 20

type metadataChange struct {
	catalogOptions map[string]json.RawMessage
	background     bool
	revision       string
	objects        map[string]json.RawMessage
	retypes        []metadata.RetypeConfirmation
}

func readMetadataChange(w http.ResponseWriter, r *http.Request) (metadataChange, bool) {
	var out metadataChange
	media, _, err := mime.ParseMediaType(single(r.Header, "Content-Type"))
	if err != nil || media != "application/json" {
		reject(w, 415, "unsupported_media_type")
		return out, false
	}
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxMetadataChangeBytes))
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			reject(w, 413, "request_too_large")
		} else {
			reject(w, 400, "invalid_metadata_request")
		}
		return out, false
	}
	// The envelope and its objects map add two levels to each standalone definition.
	body, err := jsonutil.ParseObjectWithDepth(data, jsonutil.MaxDepth+2)
	if err != nil {
		reject(w, 400, "invalid_metadata_request")
		return out, false
	}
	_, hasRetypes := body["retypes"]
	if background, exists := body["background"]; exists {
		enabled, ok := background.(bool)
		if !ok || enabled && hasRetypes {
			reject(w, 400, "invalid_metadata_request")
			return out, false
		}
		out.background = enabled
		delete(body, "background")
	}
	if edits, present := body["catalogOptions"]; present {
		lists, ok := edits.(map[string]any)
		if !ok || len(lists) == 0 || out.background {
			reject(w, 400, "invalid_metadata_request")
			return out, false
		}
		out.catalogOptions = map[string]json.RawMessage{}
		for id, raw := range lists {
			options, ok := raw.([]any)
			if !ok || !metadata.ValidCatalogID(id) {
				reject(w, 400, "invalid_metadata_request")
				return out, false
			}
			out.catalogOptions[id], err = json.Marshal(options)
			if err != nil {
				reject(w, 400, "invalid_metadata_request")
				return out, false
			}
		}
		delete(body, "catalogOptions")
	}
	if (!hasRetypes && len(body) != 2) || (hasRetypes && len(body) != 3) {
		reject(w, 400, "invalid_metadata_request")
		return out, false
	}
	revision, _ := body["revision"].(string)
	docs, ok := body["objects"].(map[string]any)
	if !validMetadataRevision(revision) || !ok || len(docs) == 0 {
		reject(w, 400, "invalid_metadata_request")
		return out, false
	}
	out.revision = revision
	out.objects = make(map[string]json.RawMessage, len(docs))
	for key, value := range docs {
		doc, ok := value.(map[string]any)
		if !ok || !metadata.ValidObjectKey(key) {
			reject(w, 400, "invalid_metadata_request")
			return out, false
		}
		raw, err := json.Marshal(doc)
		if err != nil {
			reject(w, 400, "invalid_metadata_request")
			return out, false
		}
		out.objects[key] = raw
	}
	if hasRetypes {
		retypes, valid := readRetypes(body["retypes"], out.objects)
		if !valid {
			reject(w, 400, "invalid_metadata_request")
			return out, false
		}
		out.retypes = retypes
	}
	return out, true
}

// Only the explicit save envelope can carry a one-use confirmation. Never
// merge acknowledgements into the object definitions or source journal.
func readRetypes(value any, objects map[string]json.RawMessage) ([]metadata.RetypeConfirmation, bool) {
	items, ok := value.([]any)
	if !ok || len(items) == 0 {
		return nil, false
	}
	retypes := make([]metadata.RetypeConfirmation, 0, len(items))
	seen := map[[2]string]bool{}
	for _, item := range items {
		entry, ok := item.(map[string]any)
		if !ok || len(entry) != 5 {
			return nil, false
		}
		var r metadata.RetypeConfirmation
		r.Object, _ = entry["object"].(string)
		r.Field, _ = entry["field"].(string)
		r.From, _ = entry["from"].(string)
		r.To, _ = entry["to"].(string)
		r.Irreversible, _ = entry["irreversible"].(bool)
		key := [2]string{r.Object, r.Field}
		if objects[r.Object] == nil || !r.Valid() || seen[key] {
			return nil, false
		}
		seen[key] = true
		retypes = append(retypes, r)
	}
	return retypes, true
}
