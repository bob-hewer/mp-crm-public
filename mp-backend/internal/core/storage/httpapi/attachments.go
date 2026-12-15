package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/records/identity"
	"mpcrm/internal/core/storage"
	"mpcrm/internal/utils/jsonutil"
)

// These routes share one operation across session and key authentication.
// Profile and discussion attachments are browser-only.
func (api Public) MatchAttachment(path string, web bool, out PublicResponses) (string, func(http.ResponseWriter, *http.Request, access.Principal), bool) {
	method, id, op := "", "", ""
	switch {
	case path == "/attachments":
		method, op = "POST", "stage"
	case web && path == "/profile/avatar":
		method, op = "GET, PUT, DELETE", "avatar"
	case web && strings.HasPrefix(path, "/profile/avatar/"):
		id = strings.TrimPrefix(path, "/profile/avatar/")
		if !identity.Valid(id) {
			return "", nil, false
		}
		method, op = "GET", "avatar"
	case strings.HasPrefix(path, "/attachments/"):
		var child bool
		id, op, child = strings.Cut(strings.TrimPrefix(path, "/attachments/"), "/")
		if !identity.Valid(id) {
			return "", nil, false
		}
		switch {
		case !child:
			method = "GET, DELETE"
		case op == "info":
			method = "GET"
		case op == "crop":
			method = "POST"
		default:
			return "", nil, false
		}
	default:
		return "", nil, false
	}
	return method, func(w http.ResponseWriter, r *http.Request, p access.Principal) { api.attachment(w, r, p, id, op, out) }, true
}

func (out PublicResponses) claimError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, access.ErrInvalidCredential):
		out.Unauthorized(w)
	case errors.Is(err, records.ErrForbidden):
		out.Error(w, 403, "FORBIDDEN", "File access is forbidden.")
	case errors.Is(err, records.ErrInvalid):
		out.fileError(w, storage.ErrInvalid)
	case errors.Is(err, records.ErrNotFound):
		out.fileError(w, storage.ErrNotFound)
	case errors.Is(err, records.ErrConflict):
		out.Error(w, 409, "FILE_CONFLICT", "The file is no longer available for this operation.")
	default:
		out.fileError(w, err)
	}
}

func attachmentJSON(r *http.Request, v any) error {
	media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || media != "application/json" {
		return storage.ErrInvalid
	}
	data, err := io.ReadAll(io.LimitReader(r.Body, 4097))
	if err != nil || len(data) > 4096 {
		return storage.ErrInvalid
	}
	obj, err := jsonutil.ParseObject(data)
	if err != nil {
		return storage.ErrInvalid
	}
	d := json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	if err = d.Decode(v); err != nil {
		return storage.ErrInvalid
	}
	if _, ok := v.(*storage.ImageCrop); ok && (obj["x"] == nil || obj["y"] == nil || obj["width"] == nil || obj["height"] == nil) {
		return storage.ErrInvalid
	}
	return nil
}

func relationSource(q url.Values) (storage.RelationSource, bool) {
	source := storage.RelationSource{Object: q.Get("sourceObject"), RecordID: q.Get("sourceId"), Field: q.Get("sourceField")}
	valid := len(q) == 3 && len(q["sourceObject"]) == 1 && len(q["sourceId"]) == 1 && len(q["sourceField"]) == 1 &&
		metadata.ValidObjectKey(source.Object) && identity.Valid(source.RecordID) && metadata.ValidResourceKey(source.Field)
	return source, valid
}

func (api Public) attachment(w http.ResponseWriter, r *http.Request, p access.Principal, id, op string, out PublicResponses) {
	a := api.Attachments
	if a.Files == nil || a.Claims == nil {
		out.unavailable(w)
		return
	}
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil || ((r.Method == "DELETE" || r.Method == "GET") && r.ContentLength != 0) {
		out.fileError(w, storage.ErrInvalid)
		return
	}
	var source storage.RelationSource
	if op != "stage" && len(q) != 0 {
		var valid bool
		source, valid = relationSource(q)
		if !valid || op != "" || r.Method != http.MethodGet {
			out.fileError(w, storage.ErrInvalid)
			return
		}
	}
	deadline := time.Now().Add(20 * time.Minute)
	ctl := http.NewResponseController(w)
	_ = ctl.SetReadDeadline(deadline)
	_ = ctl.SetWriteDeadline(deadline)
	ctx, cancel := context.WithDeadline(r.Context(), deadline)
	defer cancel()
	var value any
	status := 200
	switch {
	case op == "stage":
		for k, v := range q {
			if len(v) != 1 || (k != "object" && k != "field" && k != "recordId" && k != "name" && (k != "draftId" || p.KeyID != "")) {
				out.fileError(w, storage.ErrInvalid)
				return
			}
		}
		media, _, e := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if e != nil || media != "application/octet-stream" {
			out.Error(w, 415, "UNSUPPORTED_MEDIA_TYPE", "Send an application/octet-stream body.")
			return
		}
		if r.ContentLength > a.Files.UploadLimit() {
			out.fileError(w, storage.ErrTooLarge)
			return
		}
		target := storage.Target{Object: q.Get("object"), Field: q.Get("field"), RecordID: q.Get("recordId"), DraftID: q.Get("draftId"), Name: q.Get("name")}
		if target.Field == storage.AvatarField && p.KeyID == "" {
			target.Object, target.RecordID = "User", p.SubjectID
		}
		status = 201
		value, err = a.Stage(ctx, p, target, r.Body)
	case op == "avatar" && r.Method == "GET":
		if id == "" {
			id = p.SubjectID
		}
		var image *storage.ImageValue
		image, err = a.Claims.Avatar(ctx, p, id)
		value = map[string]any{"value": image}
	case op == "avatar":
		var image *storage.ImageValue
		if r.Method == "PUT" {
			image = new(storage.ImageValue)
			if err = attachmentJSON(r, image); err != nil {
				break
			}
		}
		err = a.Claims.SetAvatar(ctx, p, image)
		status = 204
	case op == "crop":
		var crop storage.ImageCrop
		if err = attachmentJSON(r, &crop); err == nil {
			value, err = a.Recrop(ctx, p, id, crop)
		}
	case r.Method == "DELETE":
		err = a.Claims.DiscardUpload(ctx, p, id)
		status = 204
	default:
		var info storage.Attachment
		if source.RecordID != "" {
			// A linked thumbnail grants neither the original filename nor a receipt.
			err = a.Claims.CheckRelationAvatar(ctx, p, id, source)
			info.Name = "avatar.png"
		} else {
			info, _, err = a.Claims.Attachment(ctx, p, id)
		}
		if err == nil && op == "info" {
			value = info
			break
		}
		if err == nil {
			f, src, e := a.Files.Download(ctx, storage.Files, id)
			if e != nil {
				err = e
				break
			}
			defer src.Close()
			w.Header().Set("Content-Type", "application/octet-stream")
			w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": info.Name}))
			w.Header().Set("Content-Length", strconv.FormatInt(f.Size, 10))
			w.Header().Set("Cache-Control", "private, no-store")
			w.Header().Set("X-Content-Type-Options", "nosniff")
			w.WriteHeader(200)
			_, _ = io.Copy(w, src)
			return
		}
	}
	if err != nil {
		out.claimError(w, err)
		return
	}
	if status == 204 {
		w.WriteHeader(status)
		return
	}
	out.JSON(w, status, value)
}
