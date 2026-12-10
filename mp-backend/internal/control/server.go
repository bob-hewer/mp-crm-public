package control

import (
	"context"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"time"

	"mpcrm/internal/protocol"
)

// NewServer limits the request read, while streaming responses use fresh
// per-frame deadlines. A command may legitimately stay silent for a long time.
func NewServer(h http.Handler) *http.Server {
	return &http.Server{Handler: h, ReadHeaderTimeout: RequestTimeout, ReadTimeout: RequestTimeout, MaxHeaderBytes: 64 << 10}
}

type response struct {
	w          http.ResponseWriter
	controller *http.ResponseController
	budget     time.Duration
}

func (r response) flush(status int, frame []byte) error {
	if err := r.controller.SetWriteDeadline(time.Now().Add(r.budget)); err != nil {
		return err
	}
	if status != 0 {
		r.w.WriteHeader(status)
	}
	if frame != nil {
		n, err := r.w.Write(frame)
		if err != nil {
			return err
		}
		if n != len(frame) {
			return io.ErrShortWrite
		}
	}
	if err := r.controller.Flush(); err != nil {
		return err
	}
	return r.controller.SetWriteDeadline(time.Time{})
}

func (r response) reject(status int, code, message string) {
	frame, err := frameBytes(failure(code, message))
	if err != nil {
		frame, _ = frameBytes(failure("INTERNAL_ERROR", "Command failed internally"))
	}
	_ = r.flush(status, frame)
}

type request struct {
	ProtocolVersion int    `json:"protocolVersion" presence:"required"`
	Command         string `json:"command" presence:"required"`
	Params          Params `json:"params" presence:"required"`
}

func decodeRequest(raw []byte) (request, error) {
	var req request
	if err := protocol.Decode(raw, &req); err != nil {
		return request{}, err
	}
	if req.ProtocolVersion < 1 || req.Command == "" || req.Params == nil {
		return request{}, errors.New("expected a positive protocolVersion, command name and params object")
	}
	return req, nil
}

func (d *Dispatcher) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/command" {
		http.NotFound(w, r)
		return
	}
	out := response{w, http.NewResponseController(w), d.writeBudget}
	w.Header().Set("Content-Type", mediaNDJSON+"; charset=utf-8")
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		out.reject(405, "INVALID_REQUEST", "POST required")
		return
	}
	media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || media != "application/json" {
		out.reject(415, "INVALID_REQUEST", "Expected application/json")
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxRequest))
	if err != nil {
		var limit *http.MaxBytesError
		if errors.As(err, &limit) {
			out.reject(413, "REQUEST_TOO_LARGE", fmt.Sprintf("Request exceeds %d bytes", maxRequest))
		} else {
			out.reject(400, "INVALID_REQUEST", "Could not read request body")
		}
		return
	}
	if err := out.controller.SetReadDeadline(time.Time{}); err != nil {
		return
	}

	req, err := decodeRequest(body)
	if err != nil {
		out.reject(400, "INVALID_REQUEST", err.Error())
		return
	}
	if req.ProtocolVersion != d.catalog.Version() {
		out.reject(409, "PROTOCOL_MISMATCH", fmt.Sprintf("Expected protocol version %d", d.catalog.Version()))
		return
	}
	cmd, ok := d.catalog.Command(req.Command)
	if !ok || cmd.Execution != "remote" {
		out.reject(404, "UNKNOWN_COMMAND", "Unknown remote command")
		return
	}
	params, err := protocol.Normalize(cmd.Params, req.Params)
	if err != nil {
		out.reject(400, "INVALID_PARAMS", err.Error())
		return
	}
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	if !cmd.AllowDuringShutdown {
		stop := context.AfterFunc(d.ordinary, cancel)
		defer stop()
		if d.ordinary.Err() != nil {
			out.reject(503, "APPLICATION_STOPPING", "Application is stopping")
			return
		}
	}
	if err := out.flush(http.StatusOK, nil); err != nil {
		return
	}
	s := stream{command: cmd, ctx: ctx, cancel: cancel, send: func(frame []byte) error { return out.flush(0, frame) }}
	data, err := invoke(ctx, d.handlers[req.Command], params, s.emit)
	s.finish(data, err)
}
