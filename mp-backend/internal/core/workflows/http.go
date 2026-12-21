package workflows

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

const (
	MaxHTTPTimeoutSeconds = 8
	MaxRequestSeconds     = 10
	MaxRequestBytes       = 100_000
	MaxRequestsPerPeriod  = 1_000_000
)

var ErrHTTPRecordTooLarge = errors.New("HTTP record exceeds the request size limit")

type HTTPEntry struct {
	Key   Binding `json:"key"`
	Value Binding `json:"value"`
}

type HTTPRateLimit struct {
	Requests int    `json:"requests"`
	Period   string `json:"period"`
}

func (limit *HTTPRateLimit) Interval() time.Duration {
	if limit == nil || limit.Requests < 1 || limit.Requests > MaxRequestsPerPeriod {
		return 0
	}
	var period time.Duration
	switch limit.Period {
	case "second":
		period = time.Second
	case "minute":
		period = time.Minute
	case "hour":
		period = time.Hour
	default:
		return 0
	}
	// Round up to database precision so a fractional interval never allows a burst.
	return time.Duration((period.Microseconds()-1)/int64(limit.Requests)+1) * time.Microsecond
}

// A direct request has a fixed operator-approved origin. A subscription
// instead owns its URL, HTTP method and signature, even for an old draft.
type HTTPOptions struct {
	BatchSize      *int           `json:"batchSize,omitempty"`
	RateLimit      *HTTPRateLimit `json:"rateLimit,omitempty"`
	Origin         string         `json:"origin,omitempty"`
	Method         string         `json:"method,omitempty"`
	URL            Binding        `json:"url,omitzero"`
	HeaderEntries  []HTTPEntry    `json:"headerEntries,omitempty"`
	BodyFields     []string       `json:"bodyFields,omitempty"`
	BodyMode       string         `json:"bodyMode,omitempty"`
	RawBody        string         `json:"rawBody,omitempty"`
	BodyEntries    []HTTPEntry    `json:"bodyEntries,omitempty"`
	Body           Binding        `json:"body,omitzero"`
	Headers        Bindings       `json:"headers,omitempty"`
	TimeoutSeconds *int           `json:"timeoutSeconds,omitempty"`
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
	selection := d.Scope == "selection" && o.BodyMode != "changes"
	if (d.Scope != "record" && !selection) || tr.HasEvent("purge") {
		return "http.bodyMode"
	}
	// Every possible start must supply the event. Manual actions and
	// card opens have no journal entry to compare.
	if o.BodyMode == "changes" && (d.ActionKey != "" || len(d.Placements) > 0 || len(tr.EventConditions()) == 0 || tr.HasEvent("read") ||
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
	BatchDigest         string
	RetryCount          *int
	Interval            time.Duration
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

// Signed transports expose no body or headers to workflow bindings. Carry
// only the retry hint on a throttled delivery, never in the error text.
type HTTPThrottle struct {
	RetryAfter string
}

func (*HTTPThrottle) Error() string { return "HTTP delivery throttled" }

type HTTPResponse struct {
	RetryAfter  string `json:"-"`
	Status      int
	Body        any
	ContentType string
}

// RetryAt accepts a delay in whole seconds or an HTTP date. Never spin
// immediately on a throttled recipient with a missing or stale deadline.
func (r HTTPResponse) RetryAt(now time.Time) time.Time {
	raw := strings.TrimSpace(r.RetryAfter)
	if seconds, err := strconv.ParseUint(raw, 10, 32); err == nil && seconds > 0 {
		return now.Add(time.Duration(seconds) * time.Second)
	}
	if at, err := http.ParseTime(raw); err == nil && at.After(now) {
		return at
	}
	return now.Add(time.Second)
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
	if o.BatchSize != nil && (!n.NeedsHTTPRecord() || *o.BatchSize < 1 || *o.BatchSize > records.MaxRequestRecords) {
		return false
	}
	if o.RateLimit != nil && o.RateLimit.Interval() == 0 {
		return false
	}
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
func (n Node) HTTPPayload(f Frame, items ...*HTTPRecord) (HTTPPayload, error) {
	var payload HTTPPayload
	var body any
	var err error
	if n.HTTP != nil {
		if !n.validHTTP() {
			return payload, records.ErrInvalid
		}
		payload.Interval = n.HTTP.RateLimit.Interval()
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
		for _, record := range items {
			if record == nil || record.Data == nil || record.ID == "" || record.Event == "" || record.Object == "" || record.Timestamp.IsZero() {
				return payload, records.ErrInvalid
			}
		}
		if size := n.HTTP.BatchSize; size != nil && len(items) > 0 && len(items) <= *size {
			body = items
		} else if size == nil && len(items) == 1 {
			body = items[0]
		} else {
			return payload, records.ErrInvalid
		}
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
		if n.NeedsHTTPRecord() {
			return payload, ErrHTTPRecordTooLarge
		}
		return payload, records.ErrInvalid
	}
	if err == nil && n.HTTP != nil && n.HTTP.BatchSize != nil {
		// Persist only the fingerprint. A retry must first reconstruct the
		// entire batch under current permissions, then match its exact bytes.
		digest := sha256.Sum256(payload.Body)
		payload.BatchDigest = hex.EncodeToString(digest[:])
	}
	return payload, err
}
