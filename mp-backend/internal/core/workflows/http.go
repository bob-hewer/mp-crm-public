package workflows

import (
	"encoding/json"
	"regexp"

	"mpcrm/internal/core/records"
)

const MaxHTTPTimeoutSeconds = 8

// HTTPOptions applies to the signed POST of an existing destination. No URL,
// request method or credential can come from the workflow frame.
type HTTPOptions struct {
	Body           Binding  `json:"body,omitzero"`
	Headers        Bindings `json:"headers,omitempty"`
	TimeoutSeconds *int     `json:"timeoutSeconds,omitempty"`
}

type HTTPPayload struct {
	Body           []byte
	Headers        map[string]string
	TimeoutSeconds int
}

// Extra headers are informational only. They are outside the body signature.
var (
	language     = regexp.MustCompile(`^[a-zA-Z]{2,8}(-[a-zA-Z0-9]{1,8})*$`)
	requestID    = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._:-]*$`)
	headerValues = map[string]*regexp.Regexp{
		"Accept-Language": language, "Content-Language": language,
		"X-Request-ID": requestID, "X-Correlation-ID": requestID,
	}
)

func ValidHTTPHeader(name, value string) bool {
	pattern := headerValues[name]
	return pattern != nil && len(value) <= 128 && pattern.MatchString(value)
}

func (o HTTPOptions) validDraft() bool {
	if !o.Body.validOptional() || !o.Headers.validDraft() ||
		o.TimeoutSeconds != nil && (*o.TimeoutSeconds < 1 || *o.TimeoutSeconds > MaxHTTPTimeoutSeconds) {
		return false
	}
	for name := range o.Headers {
		if headerValues[name] == nil {
			return false
		}
	}
	return true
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
func (n Node) HTTPPayload(f Frame) (HTTPPayload, error) {
	var payload HTTPPayload
	var body any
	var err error
	if n.HTTP != nil {
		if !n.HTTP.validDraft() || !n.HTTP.Body.empty() && len(n.With) != 0 {
			return payload, records.ErrInvalid
		}
		if n.HTTP.TimeoutSeconds != nil {
			payload.TimeoutSeconds = *n.HTTP.TimeoutSeconds
		}
		payload.Headers, err = n.HTTP.headers(f, false)
		if err != nil {
			return payload, err
		}
	}
	if n.HTTP != nil && !n.HTTP.Body.empty() {
		body, err = n.HTTP.Body.Value(f, "json")
	} else {
		body, err = n.With.Values(f, nil)
	}
	if err != nil {
		return payload, err
	}
	payload.Body, err = json.Marshal(body)
	return payload, err
}
