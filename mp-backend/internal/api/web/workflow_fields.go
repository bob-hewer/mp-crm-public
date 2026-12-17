package web

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	"mpcrm/internal/utils/jsonutil"
)

type workflowFieldReader interface {
	WorkflowFields(context.Context, iam.Principal, string) (records.WorkflowFields, error)
}

type workflowFieldPublisher interface {
	CreateWorkflowField(context.Context, iam.Principal, metadata.WorkflowFieldRequest) (string, error)
}

func (rt *Router) workflowFields(w http.ResponseWriter, r *http.Request, p iam.Principal) {
	if rt.records == nil {
		reject(w, 503, "records_unavailable")
		return
	}
	reader, ok := rt.records.Repository.(workflowFieldReader)
	if !ok {
		reject(w, 503, "records_unavailable")
		return
	}
	var input metadata.WorkflowFieldRequest
	if r.Method == http.MethodGet {
		input.Object = strings.TrimPrefix(r.URL.RawQuery, "object=")
		if input.Object == r.URL.RawQuery || !metadata.ValidObjectKey(input.Object) {
			reject(w, 400, "invalid_metadata_request")
			return
		}
	} else {
		if r.URL.RawQuery != "" {
			reject(w, 400, "invalid_metadata_request")
			return
		}
		var raw json.RawMessage
		if !decodeBody(w, r, &raw, "invalid_metadata_request") {
			return
		}
		body, err := jsonutil.ParseObject(raw)
		input.Object, _ = body["object"].(string)
		input.Key, _ = body["key"].(string)
		input.Type, _ = body["type"].(string)
		input.Revision, _ = body["revision"].(string)
		if rawLabel, exists := body["label"]; exists {
			label, ok := rawLabel.(string)
			if !ok {
				reject(w, 400, "invalid_metadata_request")
				return
			}
			input.Label = label
			delete(body, "label")
		}
		if flag, exists := body["publishExternal"]; exists {
			enabled, ok := flag.(bool)
			if !ok {
				reject(w, 400, "invalid_metadata_request")
				return
			}
			input.PublishExternal = enabled
			delete(body, "publishExternal")
		}
		if err != nil || len(body) != 4 || input.Key == "" || input.Type == "" || !metadata.ValidObjectKey(input.Object) || !validMetadataRevision(input.Revision) {
			reject(w, 400, "invalid_metadata_request")
			return
		}
	}
	view, err := reader.WorkflowFields(r.Context(), p, input.Object)
	if err != nil {
		problem := recordhttp.Failure(err)
		reject(w, problem.Status, strings.ToLower(problem.Code))
		return
	}
	if r.Method == http.MethodGet {
		reply(w, 200, view)
		return
	}
	if !view.Add {
		reject(w, 403, "metadata_forbidden")
		return
	}
	publisher, ok := rt.metadataProvider.(workflowFieldPublisher)
	if !ok {
		reject(w, 503, "metadata_unavailable")
		return
	}
	revision, err := publisher.CreateWorkflowField(r.Context(), p, input)
	if err != nil {
		metadataError(w, err, nil)
		return
	}
	reply(w, 200, map[string]string{"revision": revision})
}
