package web

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	"mpcrm/internal/utils/jsonutil"
)

// Writes verify the administrator and role references in the transaction
// accepting the metadata publication.
type RecordACL interface {
	CopyRole(context.Context, iam.Principal, string, metadata.RoleCopy) (string, error)
	RoleDefinition(context.Context, string) (metadata.RoleInspection, error)
	SubmitRoleDefinition(context.Context, iam.Principal, string, string, json.RawMessage, map[string][]metadata.RoleGrant) error
	ObjectACL(context.Context, string) (metadata.ACLView, error)
	SubmitACL(context.Context, iam.Principal, string, string, records.ObjectACL) error
}

type roleInspector interface {
	InspectRole(context.Context, iam.Principal, string) (metadata.RoleInspection, error)
}

const aclPrefix = "/admin/acl/"
const roleACLPrefix = aclPrefix + "roles/"

func (rt *Router) adminACL(w http.ResponseWriter, r *http.Request) {
	_, session, err := rt.lookupSession(r)
	if err != nil {
		iamError(w, err)
		return
	}
	if r.Method != http.MethodGet && !csrfOK(r, session.CSRFToken) {
		reject(w, 403, "invalid_csrf")
		return
	}
	if rt.acl == nil || rt.isAdministrator == nil {
		reject(w, 503, "acl_unavailable")
		return
	}
	allowed, err := rt.isAdministrator(r.Context(), session.Principal)
	if err != nil {
		reject(w, 503, "acl_unavailable")
		return
	}
	if !allowed {
		// The delegated reader never receives the full editable object ACL.
		// Its repository checks roles.read and the requested role together.
		if key, ok := strings.CutPrefix(r.URL.Path, roleACLPrefix); ok && r.Method == http.MethodGet && rt.records != nil && metadata.ValidRoleKey(key) {
			repo, ok := rt.records.Repository.(roleInspector)
			if !ok {
				reject(w, 503, "acl_unavailable")
				return
			}
			role, err := repo.InspectRole(r.Context(), session.Principal, key)
			if err != nil {
				aclError(w, err)
				return
			}
			reply(w, 200, role)
			return
		}
		reject(w, 403, "acl_forbidden")
		return
	}
	if key, ok := strings.CutPrefix(r.URL.Path, roleACLPrefix); ok {
		if source, copyRole := strings.CutSuffix(key, "/copy"); copyRole {
			var command metadata.RoleCopy
			if !decodeBody(w, r, &command, "invalid_acl") {
				return
			}
			id, err := rt.acl.CopyRole(r.Context(), session.Principal, source, command)
			if err != nil {
				aclError(w, err)
				return
			}
			reply(w, http.StatusCreated, map[string]string{"id": id})
			return
		}
		rt.roleDefinition(w, r, session.Principal, key)
		return
	}
	object := strings.TrimPrefix(r.URL.Path, aclPrefix)
	if !metadata.ValidObjectKey(object) {
		reject(w, 404, "not_found")
		return
	}
	if r.Method == http.MethodGet {
		policy, err := rt.acl.ObjectACL(r.Context(), object)
		if err != nil {
			aclError(w, err)
			return
		}
		reply(w, 200, policy)
		return
	}
	var body aclRequest
	if !decodeLimitedBody(w, r, &body, "invalid_acl", 1<<20) {
		return
	}
	if err := rt.acl.SubmitACL(r.Context(), session.Principal, object, body.Revision, body.ObjectACL); err != nil {
		aclError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// The role editor exposes only the editable current definition. Recovery
// baselines and source version headers belong exclusively to the publisher.
func (rt *Router) roleDefinition(w http.ResponseWriter, r *http.Request, p iam.Principal, key string) {
	if !metadata.ValidRoleKey(key) {
		reject(w, 404, "not_found")
		return
	}
	if r.Method == http.MethodGet {
		role, err := rt.acl.RoleDefinition(r.Context(), key)
		if err != nil {
			aclError(w, err)
			return
		}
		reply(w, 200, role)
		return
	}
	var req roleDefinitionRequest
	if !decodeLimitedBody(w, r, &req, "invalid_acl", 1<<20) {
		return
	}
	if err := rt.acl.SubmitRoleDefinition(r.Context(), p, key, req.Revision, req.Definition, req.Policies); err != nil {
		aclError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

type roleDefinitionRequest struct {
	Revision   string
	Definition json.RawMessage
	Policies   map[string][]metadata.RoleGrant
}

func (p *roleDefinitionRequest) UnmarshalJSON(raw []byte) error {
	doc, err := jsonutil.ParseObject(raw)
	if err != nil || len(doc) != 2 && len(doc) != 3 {
		return records.ErrInvalid
	}
	revision, ok := doc["revision"].(string)
	if !ok || revision == "" {
		return records.ErrInvalid
	}
	definition, ok := doc["definition"].(map[string]any)
	if !ok {
		return records.ErrInvalid
	}
	for key, value := range definition {
		switch key {
		case "objects", "admin", "files":
		case "deniedBookingResources":
			if _, ok := value.([]any); !ok {
				return records.ErrInvalid
			}
		case "settings":
			if _, ok := value.(map[string]any); !ok {
				return records.ErrInvalid
			}
		default:
			return records.ErrInvalid
		}
	}
	for _, k := range []string{"objects", "admin", "files"} {
		if _, ok := definition[k].(map[string]any); !ok {
			return records.ErrInvalid
		}
	}
	// Decoding null directly into a Go bool silently turns it into a denial.
	for _, space := range []string{"admin", "files"} {
		for _, resource := range definition[space].(map[string]any) {
			actions, ok := resource.(map[string]any)
			if !ok {
				return records.ErrInvalid
			}
			for _, value := range actions {
				if _, ok := value.(bool); !ok {
					return records.ErrInvalid
				}
			}
		}
	}
	if len(doc) == 3 {
		policies, ok := doc["policies"].(map[string]any)
		if !ok {
			return records.ErrInvalid
		}
		p.Policies = make(map[string][]metadata.RoleGrant, len(policies))
		for object, grants := range policies {
			if !metadata.ValidObjectKey(object) || !validGrantList(grants) {
				return records.ErrInvalid
			}
			raw, err := json.Marshal(grants)
			var selected []metadata.RoleGrant
			if err != nil || json.Unmarshal(raw, &selected) != nil {
				return records.ErrInvalid
			}
			p.Policies[object] = selected
		}
	}
	p.Revision = revision
	p.Definition, err = json.Marshal(definition)
	return err
}

type aclRequest metadata.ACLView

// Exact JSON names and array types matter: a misspelled or null "fields"
// must never be treated as a request to grant every field.
func (p *aclRequest) UnmarshalJSON(raw []byte) error {
	o, err := jsonutil.ParseObject(raw)
	if err != nil {
		return records.ErrInvalid
	}
	if revision, ok := o["revision"].(string); !ok || revision == "" {
		return records.ErrInvalid
	}
	for k, v := range o {
		switch k {
		case "defaultRoleId":
			if v != metadata.GeneralRoleID {
				return records.ErrInvalid
			}
		case "ownerField", "groupField":
			if field, ok := v.(string); !ok || field == "" {
				return records.ErrInvalid
			}
		case "protectedRoleIds":
			// Read-only projection. Publication resolves protection from the
			// locked catalog even if the submitted array is stale or altered.
			if _, ok := v.([]any); !ok {
				return records.ErrInvalid
			}
		case "availableScopes":
			items, ok := v.([]any)
			if !ok {
				return records.ErrInvalid
			}
			for _, item := range items {
				switch item {
				case "all", "own", "group":
				default:
					return records.ErrInvalid
				}
			}
		case "revision", "grants":
		default:
			return records.ErrInvalid
		}
	}
	if !validGrantList(o["grants"]) {
		return records.ErrInvalid
	}
	return json.Unmarshal(raw, (*metadata.ACLView)(p))
}

func validGrantList(value any) bool {
	items, ok := value.([]any)
	if !ok {
		return false
	}
	for _, item := range items {
		g, ok := item.(map[string]any)
		if !ok {
			return false
		}
		for _, key := range []string{"roleId", "action", "scope"} {
			if _, ok := g[key].(string); !ok {
				return false
			}
		}
		if g["action"] == "archive" || g["action"] == "restore" {
			return false
		}
		// This object switch cannot carry selectors, even empty ones.
		// The ACL serializer would otherwise omit empty maps.
		if g["action"] == metadata.ProtectedFieldsAction && len(g) != 3 {
			return false
		}
		for k, v := range g {
			switch k {
			case "roleId", "action", "scope":
			case "fieldAccess", "attributeAccess":
				// Individual levels are decoded by metadata.AccessLevel. A
				// null map would otherwise silently remove every exception.
				if _, ok := v.(map[string]any); !ok {
					return false
				}
			case "fields":
				fs, ok := v.([]any)
				if !ok {
					return false
				}
				for _, field := range fs {
					if _, ok := field.(string); !ok {
						return false
					}
				}
			default:
				return false
			}
		}
	}
	return true
}

func aclError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, records.ErrForbidden), errors.Is(err, iam.ErrKeyForbidden), errors.Is(err, metadata.ErrChangeForbidden):
		reject(w, 403, "acl_forbidden")
	case errors.Is(err, records.ErrNotFound):
		reject(w, 404, "not_found")
	case errors.Is(err, records.ErrInvalid), errors.Is(err, metadata.ErrInvalidChange):
		reject(w, 400, "invalid_acl")
	case errors.Is(err, metadata.ErrRoleKeyTaken):
		reject(w, 409, "role_key_taken")
	case errors.Is(err, records.ErrConflict), errors.Is(err, metadata.ErrRevisionConflict):
		reject(w, 409, "acl_conflict")
	default:
		reject(w, 503, "acl_unavailable")
	}
}
