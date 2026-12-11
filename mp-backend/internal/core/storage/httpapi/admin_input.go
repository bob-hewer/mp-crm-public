package httpapi

import (
	"encoding/json"
	"net/http"
	"slices"

	"mpcrm/internal/utils/jsonutil"
)

// Reject ambiguous member names before decoding typed provider secrets or a
// full assignment replacement. An explicit null is required to remove a replica.
func (a Admin) input(w http.ResponseWriter, r *http.Request, dst any, code string, limit int64, required, allowed []string) bool {
	var raw json.RawMessage
	if !a.Decode(w, r, &raw, code, limit) {
		return false
	}
	obj, err := jsonutil.ParseObject(raw)
	if err != nil {
		a.Error(w, 400, code)
		return false
	}
	for k := range obj {
		if !slices.Contains(allowed, k) {
			a.Error(w, 400, code)
			return false
		}
	}
	for _, k := range required {
		if _, ok := obj[k]; !ok {
			a.Error(w, 400, code)
			return false
		}
	}
	for key, value := range obj {
		if value == nil && key != "replicaId" {
			a.Error(w, 400, code)
			return false
		}
	}
	if json.Unmarshal(raw, dst) != nil {
		a.Error(w, 400, code)
		return false
	}
	return true
}
