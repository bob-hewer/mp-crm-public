package web

import (
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
)

func decodeBody(w http.ResponseWriter, r *http.Request, dst any, invalidCode string) bool {
	return decodeLimitedBody(w, r, dst, invalidCode, 16<<10)
}

func decodeLimitedBody(w http.ResponseWriter, r *http.Request, dst any, invalidCode string, limit int64) bool {
	typ, _, err := mime.ParseMediaType(single(r.Header, "Content-Type"))
	if err != nil || typ != "application/json" {
		reject(w, 415, "unsupported_media_type")
		return false
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, limit))
	dec.DisallowUnknownFields()
	err = dec.Decode(dst)
	if err == nil {
		var extra any
		err = dec.Decode(&extra)
		if errors.Is(err, io.EOF) {
			err = nil
		} else if err == nil {
			err = errors.New("extra input")
		}
	}
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		reject(w, 413, "request_too_large")
		return false
	}
	if err != nil {
		reject(w, 400, invalidCode)
		return false
	}
	return true
}
