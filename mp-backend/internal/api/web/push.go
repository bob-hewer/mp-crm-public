package web

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"mpcrm/internal/core/push"
	"mpcrm/internal/iam"
	"mpcrm/internal/utils/jsonutil"
)

const pushPrefix = "/notifications/push"

type Push interface {
	PushPublicKey(context.Context, iam.Principal) (string, error)
	SubscribePush(context.Context, iam.Principal, push.Subscription) error
	UnsubscribePush(context.Context, iam.Principal, string) error
	PushEnabled(context.Context, iam.Principal, string) (bool, error)
}

func (rt *Router) pushRoute(path string) (string, http.HandlerFunc, bool) {
	var methods string
	switch path {
	case pushPrefix + "/config":
		methods = "GET"
	case pushPrefix + "/subscription":
		methods = "PUT, DELETE"
	case pushPrefix + "/subscription/status":
		methods = "POST"
	default:
		return "", nil, false
	}
	return methods, rt.sessionAction(rt.browserPush), true
}

func (rt *Router) browserPush(w http.ResponseWriter, r *http.Request, p iam.Principal) {
	if rt.push == nil {
		reject(w, 503, "push_unavailable")
		return
	}
	if r.URL.RawQuery != "" || len(r.Header.Values("Idempotency-Key")) != 0 || r.Method == "GET" && r.ContentLength != 0 {
		reject(w, 400, "invalid_push")
		return
	}
	var sub push.Subscription
	if r.Method != "GET" {
		var raw json.RawMessage
		if !decodeBody(w, r, &raw, "invalid_push") {
			return
		}
		if !decodePush(raw, r.Method == "PUT", &sub) {
			reject(w, 400, "invalid_push")
			return
		}
	}
	ctx := r.Context()
	var err error
	var result any
	switch r.Method {
	case "GET":
		var key string
		key, err = rt.push.PushPublicKey(ctx, p)
		result = map[string]string{"publicKey": key}
	case "PUT":
		err = rt.push.SubscribePush(ctx, p, sub)
	case "DELETE":
		err = rt.push.UnsubscribePush(ctx, p, sub.Endpoint)
	case "POST":
		var enabled bool
		enabled, err = rt.push.PushEnabled(ctx, p, sub.Endpoint)
		result = map[string]bool{"enabled": enabled}
	}
	switch {
	case err == nil && result == nil:
		w.WriteHeader(http.StatusNoContent)
	case err == nil:
		reply(w, 200, result)
	case errors.Is(err, push.ErrInvalid):
		reject(w, 400, "invalid_push")
	case errors.Is(err, push.ErrConflict):
		reject(w, 409, "push_conflict")
	case errors.Is(err, iam.ErrInvalidCredential):
		iamError(w, err)
	default:
		reject(w, 503, "push_unavailable")
	}
}

// Reject duplicates and unknown or case-folded names, including in keys.
// Status and removal take only the endpoint, always in a JSON body.
func decodePush(raw json.RawMessage, subscribe bool, sub *push.Subscription) bool {
	obj, err := jsonutil.ParseObject(raw)
	if err != nil || obj["endpoint"] == nil {
		return false
	}
	if subscribe {
		keys, ok := obj["keys"].(map[string]any)
		if !ok || len(keys) != 2 || keys["auth"] == nil || keys["p256dh"] == nil {
			return false
		}
		delete(obj, "expirationTime")
		if len(obj) != 2 {
			return false
		}
	} else if len(obj) != 1 {
		return false
	}
	return json.Unmarshal(raw, sub) == nil && push.ValidEndpoint(sub.Endpoint)
}
