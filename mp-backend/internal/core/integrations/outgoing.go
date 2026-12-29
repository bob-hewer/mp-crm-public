package integrations

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/diagnostics"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

const OutgoingKind = "outgoing_webhook"
const OutgoingOccurrenceKind = "outgoing_occurrence"

type AdditionalDestination struct {
	Active  bool              `json:"active"`
	Origin  string            `json:"origin"`
	URL     workflows.Binding `json:"url,omitzero"`
	KeepURL bool              `json:"keepURL,omitempty"`
}

type RuleSettings struct {
	FromVersion     int64                  `json:"-"`
	Draft           bool                   `json:"-"`
	ActionKey       string                 `json:"actionKey,omitempty"`
	Parameters      workflows.Parameters   `json:"parameters,omitempty"`
	PrimaryDisabled bool                   `json:"primaryDisabled,omitempty"`
	Additional      *AdditionalDestination `json:"additional,omitempty"`
	KeepURL         bool                   `json:"keepURL,omitempty"`
	KeepBody        bool                   `json:"keepBody,omitempty"`
	KeepHeaders     bool                   `json:"keepHeaders,omitempty"`
	Label           string                 `json:"label"`
	Active          bool                   `json:"active"`
	Object          string                 `json:"object"`
	Scope           string                 `json:"scope"`
	Trigger         workflows.Trigger      `json:"trigger"`
	HTTP            workflows.HTTPOptions  `json:"http"`
}

type OutgoingRule struct {
	Versions         []int64       `json:"versions,omitempty"`
	PublishedVersion int64         `json:"-"`
	Unpublished      *RuleSettings `json:"-"`
	WorkingVersion   int64         `json:"workingVersion"`
	ActiveVersion    int64         `json:"activeVersion"`
	ID               string        `json:"id"`
	Revision         int64         `json:"revision"`
	RuleSettings
}

type DeliveryAttempt struct {
	Diagnostic *diagnostics.Event `json:"diagnostic,omitempty"`
	At         time.Time          `json:"at"`
	RetryCount int                `json:"retryCount"`
	Status     int                `json:"status,omitempty"`
}

type Delivery struct {
	Diagnostic  *diagnostics.Event `json:"diagnostic,omitempty"`
	Attempts    []DeliveryAttempt  `json:"attempts,omitempty"`
	NextAt      *time.Time         `json:"nextAt,omitempty"`
	Destination string             `json:"destination"`
	ID          string             `json:"id"`
	At          time.Time          `json:"at"`
	State       string             `json:"state"`
	Status      int                `json:"status,omitempty"`
}

type RuleSummary struct {
	WorkingVersion   int64  `json:"workingVersion"`
	ActiveVersion    int64  `json:"activeVersion"`
	PrimaryDisabled  bool   `json:"primaryDisabled,omitempty"`
	AdditionalActive *bool  `json:"additionalActive,omitempty"`
	ID               string `json:"id"`
	Revision         int64  `json:"revision"`
	Label            string `json:"label"`
	Object           string `json:"object"`
	Active           bool   `json:"active"`
}
type RulePage struct {
	Items   []RuleSummary `json:"items"`
	More    bool          `json:"more"`
	Origins []string      `json:"origins,omitempty"`
}

type ExampleInput struct {
	Values map[string]any `json:"values,omitempty"`
	OutgoingRule
	Version    int64     `json:"version,omitempty"`
	PreparedAt time.Time `json:"preparedAt,omitzero"`
	RecordID   string    `json:"recordId,omitempty"`
}

type ExampleRecipient struct {
	Status      int    `json:"status,omitempty"`
	Failed      bool   `json:"failed,omitempty"`
	Response    string `json:"response,omitempty"`
	Destination string `json:"destination"`
	URL         string `json:"url,omitempty"`
}

type OutgoingExample struct {
	Version     int64              `json:"version,omitempty"`
	PreparedAt  time.Time          `json:"preparedAt"`
	Method      string             `json:"method"`
	Headers     map[string]string  `json:"headers,omitempty"`
	ContentType string             `json:"contentType,omitempty"`
	Body        string             `json:"body,omitempty"`
	Items       []ExampleRecipient `json:"items"`
}

type OutgoingStore interface {
	OutgoingExample(context.Context, access.Principal, ExampleInput, bool) (OutgoingExample, error)
	ListOutgoing(context.Context, access.Principal, string, int, int) (RulePage, error)
	OutgoingVersion(context.Context, access.Principal, string, int64) (OutgoingRule, error)
	Outgoing(context.Context, access.Principal, string) (OutgoingRule, error)
	ActivateOutgoing(context.Context, access.Principal, string, int64, bool) (OutgoingRule, error)
	RecoverOutgoing(context.Context, access.Principal, string, int64, bool, string) (OutgoingRule, error)
	DeleteOutgoing(context.Context, access.Principal, string, int64) error
	SaveOutgoing(context.Context, access.Principal, string, int64, RuleSettings) (OutgoingRule, error)
	OutgoingHistory(context.Context, access.Principal, string) ([]Delivery, error)
}

// Reuse exactly the trigger, binding and body checks of a direct HTTP step.
// No workflow is created or executed on behalf of this rule.
func (r RuleSettings) Definition() workflows.Definition {
	return workflows.Definition{Label: r.Label, Object: r.Object, Scope: r.Scope, Trigger: r.Trigger, Parameters: r.Parameters, ActionKey: r.ActionKey,
		Start: "send", Nodes: map[string]workflows.Node{"send": {Kind: "http", HTTP: &r.HTTP, Next: "done"}, "done": {Kind: "end"}}}
}

func (r RuleSettings) Validate(c *metadata.Catalog, requests WorkflowRequests) error {
	tr := r.Trigger
	if strings.TrimSpace(r.Label) == "" || r.Object == "User" || tr.WebhookKey != "" {
		return records.ErrInvalid
	}
	if r.Scope != "record" && r.Scope != "object" && r.Scope != "global" {
		return records.ErrInvalid
	}
	// An empty trigger explicitly selects actions. An unfinished list of
	// automatic conditions must never silently turn into an action-only rule.
	if tr.Empty() && (tr.Events != nil || tr.Conditions != nil || tr.Fields != nil) || !tr.Empty() && len(r.Parameters) > 0 {
		return records.ErrInvalid
	}
	if r.Additional != nil {
		other := r
		other.HTTP.Origin, other.HTTP.URL = r.Additional.Origin, r.Additional.URL
		if err := other.validateRequest(c, requests); err != nil {
			return err
		}
	}
	return r.validateRequest(c, requests)
}

func (r RuleSettings) validateRequest(c *metadata.Catalog, requests WorkflowRequests) error {
	if err := r.Definition().ValidateOutgoingRequest(c); err != nil {
		return err
	}
	address, err := r.HTTP.Address(nil, true)
	if err != nil || r.HTTP.URL.Literal == nil || requests.Send == nil || !requests.Origins.Allows(r.HTTP.Origin, address) {
		return records.ErrInvalid
	}
	return nil
}

// Runtime consumers always use the published settings. Only editing and
// explicit previews can read the working copy from the sealed envelope.
func (r OutgoingRule) WorkingCopy() OutgoingRule {
	if r.Unpublished != nil {
		active := r.Active
		r.RuleSettings = *r.Unpublished
		r.Active = active
		r.Unpublished = nil
	}
	if r.Active {
		r.ActiveVersion = r.PublishedVersion
	} else {
		r.ActiveVersion = 0
	}
	return r
}

// Return only modes and non-sensitive controls. A client can keep or replace
// saved values, but never receives the old request path, headers or literals.
func (r OutgoingRule) Redacted() OutgoingRule {
	r = r.WorkingCopy()
	h := r.HTTP
	r.KeepURL = true
	if a := r.Additional; a != nil {
		r.Additional = &AdditionalDestination{Active: a.Active, Origin: a.Origin, KeepURL: true}
	}
	r.KeepHeaders = len(h.HeaderEntries) > 0
	r.KeepBody = h.BodyMode == "raw" || h.BodyMode == "" && (len(h.BodyEntries) > 0 || !emptyBinding(h.Body))
	r.HTTP = workflows.HTTPOptions{Origin: h.Origin, Method: h.Method, TimeoutSeconds: h.TimeoutSeconds, BatchSize: h.BatchSize, RateLimit: h.RateLimit, BodyMode: h.BodyMode, BodyFields: h.BodyFields}
	if r.KeepBody {
		r.HTTP.BodyMode = ""
	}
	return r
}

func emptyBinding(b workflows.Binding) bool {
	return b.Ref == "" && b.Expression == "" && b.Draft == nil && b.Literal == nil
}

// Replacing the recipient requires supplying all private values again.
// Otherwise editing a URL would let a new recipient collect saved literals.
func (r *RuleSettings) ApplySaved(previous OutgoingRule) error {
	if r.KeepURL {
		if previous.ID == "" || r.HTTP.Origin != previous.HTTP.Origin || !emptyBinding(r.HTTP.URL) {
			return records.ErrInvalid
		}
		r.HTTP.URL = previous.HTTP.URL
	} else if r.KeepBody || r.KeepHeaders {
		return records.ErrInvalid
	}
	if a := r.Additional; a != nil {
		if a.KeepURL {
			if previous.Additional == nil || a.Origin != previous.Additional.Origin || !emptyBinding(a.URL) {
				return records.ErrInvalid
			}
			a.URL, a.KeepURL = previous.Additional.URL, false
		} else if r.KeepBody || r.KeepHeaders {
			return records.ErrInvalid
		}
	}
	if r.KeepBody {
		if !previous.Redacted().KeepBody || r.HTTP.BodyMode != "" || !emptyBinding(r.HTTP.Body) || r.HTTP.RawBody != "" || len(r.HTTP.BodyEntries) > 0 {
			return records.ErrInvalid
		}
		r.HTTP.BodyMode, r.HTTP.RawBody, r.HTTP.Body, r.HTTP.BodyEntries = previous.HTTP.BodyMode, previous.HTTP.RawBody, previous.HTTP.Body, previous.HTTP.BodyEntries
	}
	if r.KeepHeaders {
		if len(previous.HTTP.HeaderEntries) == 0 || len(r.HTTP.HeaderEntries) > 0 {
			return records.ErrInvalid
		}
		r.HTTP.HeaderEntries = previous.HTTP.HeaderEntries
	}
	r.KeepURL, r.KeepHeaders, r.KeepBody = false, false, false
	return nil
}

// All request bindings may carry private material. Bind them to the publication
// and its authority, independently of the signed subscription format.
func (r OutgoingRule) associatedData(actor string) []byte {
	data := fmt.Appendf(nil, "mpcrm-outgoing/1/%s/%d/%s/%s", r.ID, r.Revision, actor, r.Object)
	// Bind the request to its public trigger key while keeping the exact
	// original associated data for existing rules without a subscription.
	if r.ActionKey != "" {
		data = fmt.Appendf(data, "/action/%s", r.ActionKey)
	}
	return data
}

// Embed the original request to read installations with one recipient.
type sealedRequest struct {
	Unpublished *RuleSettings        `json:"unpublished,omitempty"`
	Parameters  workflows.Parameters `json:"parameters,omitempty"`
	workflows.HTTPOptions
	PrimaryDisabled bool                   `json:"primaryDisabled,omitempty"`
	Additional      *AdditionalDestination `json:"additional,omitempty"`
}

func (w *Outbound) SealRule(r OutgoingRule, actor string) ([]byte, error) {
	if w == nil {
		return nil, records.ErrUnavailable
	}
	raw, err := json.Marshal(sealedRequest{Unpublished: r.Unpublished, HTTPOptions: r.HTTP, PrimaryDisabled: r.PrimaryDisabled, Additional: r.Additional, Parameters: r.Parameters})
	if err != nil {
		return nil, err
	}
	return w.cipher.Seal(nil, nil, raw, r.associatedData(actor)), nil
}

func (w *Outbound) OpenRule(r *OutgoingRule, actor string, sealed []byte) error {
	if w == nil {
		return records.ErrUnavailable
	}
	raw, err := w.cipher.Open(nil, nil, sealed, r.associatedData(actor))
	var request sealedRequest
	if err != nil || json.Unmarshal(raw, &request) != nil {
		return records.ErrInvalid
	}
	r.Unpublished = request.Unpublished
	r.Parameters = request.Parameters
	r.HTTP, r.PrimaryDisabled, r.Additional = request.HTTPOptions, request.PrimaryDisabled, request.Additional
	return nil
}

// Report projects persisted response statuses after the history grant check.
// The most recent admitted attempt can still be awaiting its first response.
func (d *Delivery) Report() {
	d.Diagnostic = nil
	switch d.State {
	case "failed", "skipped", "httpRecordTooLarge", "httpBatchChanged":
		d.Diagnostic = diagnostics.Failure(d.ID, OutgoingKind, d.State, "delivery", d.ID)
	}
	for i := range d.Attempts {
		a := &d.Attempts[i]
		a.Diagnostic = nil
		if a.Status >= 200 && a.Status < 300 {
			continue
		}
		code := "httpRejected"
		if a.Status == 0 {
			if i == len(d.Attempts)-1 && d.State == "running" {
				continue
			}
			code = "httpUnknown"
		}
		a.Diagnostic = diagnostics.Attempt("delivery", d.ID, int64(a.RetryCount), code)
	}
}
