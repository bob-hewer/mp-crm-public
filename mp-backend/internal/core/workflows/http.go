package workflows

import (
	"encoding/json"
	"regexp"
	"slices"
	"strings"
	"time"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

const (
	MaxHTTPTimeoutSeconds = 8
	MaxRequestSeconds     = 10
	MaxRequestBytes       = 100_000
)

type HTTPEntry struct {
	Key   Binding `json:"key"`
	Value Binding `json:"value"`
}

// A direct request has a fixed operator-approved origin. A subscription
// instead owns its URL, HTTP method and signature, even for an old draft.
type HTTPOptions struct {
	Origin         string      `json:"origin,omitempty"`
	Method         string      `json:"method,omitempty"`
	URL            Binding     `json:"url,omitzero"`
	HeaderEntries  []HTTPEntry `json:"headerEntries,omitempty"`
	BodyFields     []string    `json:"bodyFields,omitempty"`
	BodyMode       string      `json:"bodyMode,omitempty"`
	RawBody        string      `json:"rawBody,omitempty"`
	BodyEntries    []HTTPEntry `json:"bodyEntries,omitempty"`
	Body           Binding     `json:"body,omitzero"`
	Headers        Bindings    `json:"headers,omitempty"`
	TimeoutSeconds *int        `json:"timeoutSeconds,omitempty"`
}

// HTTPRecord is the single-record envelope sent to external recipients.
type HTTPRecord struct {
	Event     string         `json:"event"`
	Object    string         `json:"object"`
	ID        string         `json:"id"`
	Timestamp time.Time      `json:"timestamp"`
	Data      map[string]any `json:"data"`
}

func (n Node) NeedsHTTPRecord() bool {
	return n.HTTP != nil && (n.HTTP.BodyMode == "fields" || n.HTTP.BodyMode == "record" || n.HTTP.BodyMode == "changes")
}

func (o HTTPOptions) renderBody(f Frame) (string, error) {
	if o.RawBody == "" {
		return "", records.ErrInvalid
	}
	return f.renderText(o.RawBody, nil, 0)
}

func (o HTTPOptions) recordSourceIssue(d Definition) string {
	tr := d.Trigger
	if d.Scope != "record" || tr.HasEvent("purge") {
		return "http.bodyMode"
	}
	// Every possible start must supply the event. Manual actions and
	// card opens have no journal entry to compare.
	if o.BodyMode == "changes" && (len(d.Placements) > 0 || len(tr.EventConditions()) == 0 || tr.HasEvent("read") ||
		tr.WebhookKey != "" || tr.DateField != "" || tr.Pipeline) {
		return "http.bodyMode"
	}
	return ""
}

func (o HTTPOptions) recordIssue(c *metadata.Catalog, d Definition) string {
	if issue := o.recordSourceIssue(d); issue != "" {
		return issue
	}
	if o.BodyMode == "fields" && len(o.BodyFields) == 0 {
		return "http.bodyFields"
	}
	for i, field := range o.BodyFields {
		if FieldKind(c, d.Object, field) == "" || slices.Contains(o.BodyFields[:i], field) {
			return "http.bodyFields"
		}
	}
	return ""
}

type HTTPPayload struct {
	Origin, Method, URL string
	Body                []byte
	Headers             map[string]string
	TimeoutSeconds      int
}

func HTTPContentType(body []byte) string {
	if len(body) == 0 {
		return ""
	}
	if json.Valid(body) {
		return "application/json"
	}
	return "text/plain; charset=utf-8"
}

type HTTPResponse struct {
	Status      int
	Body        any
	ContentType string
}

func (r HTTPResponse) Bind(f Frame, id string) {
	f.Put(id+".status", "integer", int64(r.Status))
	f.Put(id+".body", "json", r.Body)
	f.Put(id+".contentType", "text", r.ContentType)
}

func (n Node) DirectHTTP() bool {
	return n.Kind == "http" && n.HTTP != nil && (n.HTTP.Origin != "" || n.HTTP.Method != "" || !n.HTTP.URL.empty())
}

func ValidRequestMethod(method string) bool {
	switch method {
	case "GET", "POST", "PUT", "PATCH", "DELETE":
		return true
	}
	return false
}

// Extra headers are informational only. They are outside the body signature.
var (
	language     = regexp.MustCompile(`^[a-zA-Z]{2,8}(-[a-zA-Z0-9]{1,8})*$`)
	requestID    = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._:-]*$`)
	headerValues = map[string]*regexp.Regexp{
		"Accept-Language": language, "Content-Language": language,
		"X-Request-ID": requestID, "X-Correlation-ID": requestID,
	}
	customName   = regexp.MustCompile(`^X-Workflow-[A-Za-z][A-Za-z0-9-]{0,47}$`)
	reservedName = regexp.MustCompile(`(?i)(auth|cookie|secret|token|key|password|signature|credential)`)
	customValue  = regexp.MustCompile(`^[ -~]{1,128}$`)
)

func ValidHTTPHeader(name, value string) bool {
	pattern := headerValues[name]
	return pattern != nil && len(value) <= 128 && pattern.MatchString(value)
}

// Direct requests may carry metadata, never credentials or framing headers.
func ValidRequestHeader(name, value string) bool {
	if name == "Accept" {
		return value == "application/json" || value == "text/plain" || value == "*/*"
	}
	if customName.MatchString(name) && !reservedName.MatchString(name) {
		return customValue.MatchString(value)
	}
	return ValidHTTPHeader(name, value)
}

func (n Node) validHTTP() bool {
	o := n.HTTP
	timeout := MaxHTTPTimeoutSeconds
	if n.DirectHTTP() {
		timeout = MaxRequestSeconds
		if n.Destination != "" || len(n.With) != 0 || !ValidRequestMethod(o.Method) || !o.URL.validOptional() ||
			len(o.Origin) > 2048 || len(o.HeaderEntries) > 20 || len(o.Headers) > 0 {
			return false
		}
	} else if len(o.HeaderEntries) > 0 || len(o.BodyEntries) > 0 {
		return false
	}
	if o.BodyMode != "" && (!o.Body.empty() || len(n.With) > 0 || len(o.BodyEntries) > 0) ||
		o.BodyMode != "raw" && o.RawBody != "" || len(o.RawBody) > MaxRequestBytes ||
		o.BodyMode != "fields" && len(o.BodyFields) != 0 || len(o.BodyFields) > 1000 {
		return false
	}
	switch o.BodyMode {
	case "", "none", "raw", "fields", "record", "changes":
	default:
		return false
	}
	if !o.Body.validOptional() || !o.Headers.validDraft() || len(o.BodyEntries) > 100 ||
		(!o.Body.empty() && (len(n.With) != 0 || len(o.BodyEntries) != 0)) || len(o.BodyEntries) > 0 && len(n.With) > 0 ||
		o.TimeoutSeconds != nil && (*o.TimeoutSeconds < 1 || *o.TimeoutSeconds > timeout) {
		return false
	}
	for _, entries := range [][]HTTPEntry{o.HeaderEntries, o.BodyEntries} {
		for _, entry := range entries {
			if entry.Key.empty() || !entry.Key.validOptional() || entry.Value.empty() || !entry.Value.validOptional() {
				return false
			}
		}
	}
	for name := range o.Headers {
		if headerValues[name] == nil {
			return false
		}
	}
	return true
}

// Bind names before testing uniqueness. The same key may arise from two
// unrelated sources, and header names are case insensitive.
func resolveEntries(entries []HTTPEntry, f Frame, headers, check bool) (map[string]any, error) {
	values := make(map[string]any, len(entries))
	seen := map[string]bool{}
	for _, entry := range entries {
		key, err := entry.Key.resolve(f, "text", check)
		if err != nil {
			return nil, err
		}
		kind := "json"
		if headers {
			kind = ""
		}
		value, err := entry.Value.resolve(f, kind, check)
		if err != nil || headers && value.Kind != "text" && value.Kind != "uuid" {
			return nil, records.ErrInvalid
		}
		if check && entry.Key.Literal == nil {
			continue
		}
		name, _ := key.Data.(string)
		identity := name
		if headers {
			identity = strings.ToLower(name)
		}
		if strings.TrimSpace(name) == "" || seen[identity] {
			return nil, records.ErrInvalid
		}
		seen[identity] = true
		if headers {
			if check && entry.Value.Literal == nil {
				if headerValues[name] == nil && name != "Accept" && (!customName.MatchString(name) || reservedName.MatchString(name)) {
					return nil, records.ErrInvalid
				}
			} else if text, ok := value.Data.(string); !ok || !ValidRequestHeader(name, text) {
				return nil, records.ErrInvalid
			}
		}
		values[name] = value.Data
	}
	return values, nil
}

func (o HTTPOptions) Address(f Frame, check bool) (string, error) {
	raw, err := o.URL.resolve(f, "text", check)
	if err != nil {
		return "", err
	}
	if check && o.URL.Literal == nil {
		return o.Origin, nil
	}
	address, _ := raw.Data.(string)
	if strings.HasPrefix(address, "/") && !strings.HasPrefix(address, "//") {
		address = o.Origin + address
	}
	if address == "" || address != o.Origin && !strings.HasPrefix(address, o.Origin+"/") {
		return "", records.ErrInvalid
	}
	return address, nil
}

func (o HTTPOptions) headers(f Frame, check bool) (map[string]string, error) {
	values := make(map[string]string, len(o.Headers))
	for name, b := range o.Headers {
		v, err := b.resolve(f, "", check)
		if err != nil || v.Kind != "text" && v.Kind != "uuid" {
			return nil, records.ErrInvalid
		}
		if !check || b.Literal != nil {
			value, ok := v.Data.(string)
			if !ok || !ValidHTTPHeader(name, value) {
				return nil, records.ErrInvalid
			}
			values[name] = value
		}
	}
	return values, nil
}

// HTTPPayload resolves the request before the durable sending event. Failures
// here cannot be mistaken for an ambiguous transport failure and retried.
func (n Node) HTTPPayload(f Frame, record *HTTPRecord) (HTTPPayload, error) {
	var payload HTTPPayload
	var body any
	var err error
	if n.HTTP != nil {
		if !n.validHTTP() {
			return payload, records.ErrInvalid
		}
		if n.HTTP.TimeoutSeconds != nil {
			payload.TimeoutSeconds = *n.HTTP.TimeoutSeconds
		}
		if n.DirectHTTP() {
			payload.Origin, payload.Method = n.HTTP.Origin, n.HTTP.Method
			payload.URL, err = n.HTTP.Address(f, false)
			if err != nil {
				return payload, err
			}
			headers, e := resolveEntries(n.HTTP.HeaderEntries, f, true, false)
			if e != nil {
				return payload, e
			}
			payload.Headers = make(map[string]string, len(headers))
			for key, v := range headers {
				payload.Headers[key] = v.(string)
			}
		} else {
			payload.Headers, err = n.HTTP.headers(f, false)
			if err != nil {
				return payload, err
			}
		}
		switch n.HTTP.BodyMode {
		case "none":
			return payload, nil
		case "raw":
			text, err := n.HTTP.renderBody(f)
			payload.Body = []byte(text)
			return payload, err
		}
	}
	if n.NeedsHTTPRecord() {
		if record == nil || record.Data == nil || record.ID == "" || record.Event == "" || record.Object == "" || record.Timestamp.IsZero() {
			return payload, records.ErrInvalid
		}
		body = record
	} else if n.HTTP != nil && !n.HTTP.Body.empty() {
		body, err = n.HTTP.Body.Value(f, "json")
	} else if n.DirectHTTP() && len(n.HTTP.BodyEntries) > 0 {
		body, err = resolveEntries(n.HTTP.BodyEntries, f, false, false)
	} else if n.DirectHTTP() {
		return payload, nil
	} else {
		body, err = n.With.Values(f, nil)
	}
	if err != nil {
		return payload, err
	}
	payload.Body, err = json.Marshal(body)
	if n.DirectHTTP() && len(payload.Body) > MaxRequestBytes {
		return payload, records.ErrInvalid
	}
	return payload, err
}
