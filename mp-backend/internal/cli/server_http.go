package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"mime"
	"net/http"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"mpcrm/internal/utils/jsonutil"
)

type executeFunc = func(context.Context, Request, io.Writer, io.Writer) error
type admitFunc = func(context.Context, Request) (context.Context, func(), error)

type commandHTTP struct {
	execute executeFunc
	admit   admitFunc
	logs    *log.Logger
	limits  transportLimits
}

func NewHTTPServer(execute executeFunc, admit admitFunc, logs *log.Logger) *http.Server {
	if logs == nil {
		logs = log.Default()
	}
	h := &commandHTTP{execute: execute, admit: admit, logs: logs, limits: defaultLimits}
	return &http.Server{Handler: h, ReadHeaderTimeout: h.limits.read, ReadTimeout: h.limits.read, MaxHeaderBytes: 64 << 10, ErrorLog: logs}
}

type frameWriter struct {
	w          http.ResponseWriter
	controller *http.ResponseController
	budget     time.Duration
}

func (r frameWriter) flush(status int, frame []byte) error {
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

func (r frameWriter) reject(status int, e *CommandError) {
	frame, err := frameBytes(failure(e.Code, e.Message, ExitCode(e)))
	if err != nil {
		frame, _ = frameBytes(failure("INTERNAL_ERROR", "Command failed internally", 1))
	}
	_ = r.flush(status, frame)
}

func invalidRequest(message string) *CommandError {
	return &CommandError{Code: "INVALID_REQUEST", Message: message, ExitCode: 1}
}

func (req Request) validate() error {
	if req.Version < 1 || req.Args == nil {
		return errors.New("expected a positive version and an args array")
	}
	if !filepath.IsAbs(req.Cwd) || !utf8.ValidString(req.Cwd) || strings.ContainsRune(req.Cwd, 0) {
		return errors.New("cwd must be an absolute UTF-8 path")
	}
	for _, arg := range req.Args {
		if !utf8.ValidString(arg) {
			return errors.New("args must contain UTF-8 strings")
		}
	}
	return nil
}

func decodeRequest(raw []byte) (Request, *CommandError) {
	obj, err := jsonutil.ParseObject(raw)
	if err != nil {
		return Request{}, invalidRequest(err.Error())
	}
	version, ok := readInt(obj["version"])
	legacy, old := readInt(obj["protocolVersion"])
	if (ok && version > 0 && version != Version) || (!ok && old && legacy > 0 && legacy != Version) {
		return Request{}, &CommandError{Code: "PROTOCOL_MISMATCH", Message: fmt.Sprintf("Expected protocol version %d", Version), ExitCode: 1}
	}
	args, hasArgs := obj["args"].([]any)
	cwd, isString := obj["cwd"].(string)
	if len(obj) != 3 || !ok || !hasArgs || !isString {
		return Request{}, invalidRequest("Expected version, args and cwd")
	}
	req := Request{Version: version, Args: make([]string, len(args)), Cwd: cwd}
	for i, arg := range args {
		text, ok := arg.(string)
		if !ok {
			return Request{}, invalidRequest("args must contain only strings")
		}
		req.Args[i] = text
	}
	if err := req.validate(); err != nil {
		return Request{}, invalidRequest(err.Error())
	}
	return req, nil
}

func (h *commandHTTP) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/command" {
		http.NotFound(w, r)
		return
	}
	out := frameWriter{w, http.NewResponseController(w), h.limits.write}
	w.Header().Set("Content-Type", mediaNDJSON+"; charset=utf-8")
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		out.reject(405, invalidRequest("POST required"))
		return
	}
	media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || media != "application/json" {
		out.reject(415, invalidRequest("Expected application/json"))
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxRequest))
	if err != nil {
		var limit *http.MaxBytesError
		if errors.As(err, &limit) {
			out.reject(413, &CommandError{Code: "REQUEST_TOO_LARGE", Message: fmt.Sprintf("Request exceeds %d bytes", maxRequest), ExitCode: 1})
		} else {
			out.reject(400, invalidRequest("Could not read request body"))
		}
		return
	}
	if err := out.controller.SetReadDeadline(time.Time{}); err != nil {
		return
	}
	req, fault := decodeRequest(body)
	if fault != nil {
		status := http.StatusBadRequest
		if fault.Code == "PROTOCOL_MISMATCH" {
			status = http.StatusConflict
		}
		out.reject(status, fault)
		return
	}
	ctx := r.Context()
	if h.admit != nil {
		var done func()
		ctx, done, err = h.admit(ctx, req)
		if done != nil {
			defer done()
		}
		if err != nil {
			var ce *CommandError
			if errors.As(err, &ce) && ce != nil {
				status := http.StatusOK
				if ce.Code == "APPLICATION_STOPPING" {
					status = http.StatusServiceUnavailable
				}
				out.reject(status, ce)
			} else {
				out.reject(500, &CommandError{Code: "INTERNAL_ERROR", Message: "Command admission failed", ExitCode: 1})
				h.logs.Printf("command admission failed: %v", err)
			}
			return
		}
	}
	if err := out.flush(http.StatusOK, nil); err != nil {
		return
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	s := newStream(ctx, cancel, req.Cwd, func(frame []byte) error { return out.flush(0, frame) })
	ctx = context.WithValue(ctx, responseKey{}, s)
	s.finish(invoke(ctx, req, s, h.execute), h.logs)
}
