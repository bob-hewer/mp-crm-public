package integrations

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

const OutgoingKind = "outgoing_webhook"

type RuleSettings struct {
	KeepURL     bool                  `json:"keepURL,omitempty"`
	KeepBody    bool                  `json:"keepBody,omitempty"`
	KeepHeaders bool                  `json:"keepHeaders,omitempty"`
	Label       string                `json:"label"`
	Active      bool                  `json:"active"`
	Object      string                `json:"object"`
	Scope       string                `json:"scope"`
	Trigger     workflows.Trigger     `json:"trigger"`
	HTTP        workflows.HTTPOptions `json:"http"`
}

type OutgoingRule struct {
	ID       string `json:"id"`
	Revision int64  `json:"revision"`
	RuleSettings
}

type Delivery struct {
	ID     string    `json:"id"`
	At     time.Time `json:"at"`
	State  string    `json:"state"`
	Status int       `json:"status,omitempty"`
}

type RuleSummary struct {
	ID       string `json:"id"`
	Revision int64  `json:"revision"`
	Label    string `json:"label"`
	Object   string `json:"object"`
	Active   bool   `json:"active"`
}
type RulePage struct {
	Items   []RuleSummary `json:"items"`
	More    bool          `json:"more"`
	Origins []string      `json:"origins,omitempty"`
}

type OutgoingStore interface {
	ListOutgoing(context.Context, access.Principal, string, int, int) (RulePage, error)
	Outgoing(context.Context, access.Principal, string) (OutgoingRule, error)
	ActivateOutgoing(context.Context, access.Principal, string, int64, bool) (OutgoingRule, error)
	DeleteOutgoing(context.Context, access.Principal, string, int64) error
	SaveOutgoing(context.Context, access.Principal, string, int64, RuleSettings) (OutgoingRule, error)
	OutgoingHistory(context.Context, access.Principal, string) ([]Delivery, error)
}

// Reuse exactly the trigger, binding and body checks of a direct HTTP step.
// No workflow is created or executed on behalf of this rule.
func (r RuleSettings) Definition() workflows.Definition {
	return workflows.Definition{Label: r.Label, Object: r.Object, Scope: r.Scope, Trigger: r.Trigger,
		Start: "send", Nodes: map[string]workflows.Node{"send": {Kind: "http", HTTP: &r.HTTP, Next: "done"}, "done": {Kind: "end"}}}
}

func (r RuleSettings) Validate(c *metadata.Catalog, requests WorkflowRequests) error {
	tr := r.Trigger
	if strings.TrimSpace(r.Label) == "" || r.Object == "User" || tr.Pipeline || tr.Scheduled() || tr.DateField != "" || tr.WebhookKey != "" || len(tr.EventConditions()) == 0 {
		return records.ErrInvalid
	}
	for _, condition := range tr.EventConditions() {
		if !slices.Equal(condition.Events, []string{"create"}) || len(condition.Fields) > 0 || condition.FieldMode != "" {
			return records.ErrInvalid
		}
	}
	if err := r.Definition().Validate(c, nil); err != nil {
		return err
	}
	address, err := r.HTTP.Address(nil, true)
	if err != nil || r.HTTP.URL.Literal == nil || requests.Send == nil || !requests.Origins.Allows(r.HTTP.Origin, address) {
		return records.ErrInvalid
	}
	return nil
}

// Return only modes and non-sensitive controls. A client can keep or replace
// saved values, but never receives the old request path, headers or literals.
func (r OutgoingRule) Redacted() OutgoingRule {
	h := r.HTTP
	r.KeepURL = true
	r.KeepHeaders = len(h.HeaderEntries) > 0
	r.KeepBody = h.BodyMode == "raw" || h.BodyMode == "" && (len(h.BodyEntries) > 0 || !emptyBinding(h.Body))
	r.HTTP = workflows.HTTPOptions{Origin: h.Origin, Method: h.Method, TimeoutSeconds: h.TimeoutSeconds, BodyMode: h.BodyMode, BodyFields: h.BodyFields}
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
	return fmt.Appendf(nil, "mpcrm-outgoing/1/%s/%d/%s/%s", r.ID, r.Revision, actor, r.Object)
}

func (w *Outbound) SealRule(r OutgoingRule, actor string) ([]byte, error) {
	if w == nil {
		return nil, records.ErrUnavailable
	}
	raw, err := json.Marshal(r.HTTP)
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
	if err != nil || json.Unmarshal(raw, &r.HTTP) != nil {
		return records.ErrInvalid
	}
	return nil
}
