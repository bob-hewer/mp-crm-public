package postgres

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"strings"

	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/metadata"
)

// Use a fresh per-archive wrapping key, which exists only inside the outer
// authenticated ciphertext. The host's webhook key is never exported.
func (s *systemSnapshot) rewrapWebhooks(host *integrations.Outbound, export bool) error {
	if len(s.Tables[webhookSubscriptions])+len(s.Tables[outgoingRules])+len(s.Tables[outgoingVersions]) == 0 {
		return nil
	}
	if host == nil {
		return systemError("secret")
	}
	if export {
		s.WrappingKey = make([]byte, 32)
		rand.Read(s.WrappingKey)
	}
	if len(s.WrappingKey) != 32 {
		return systemError("secret")
	}
	archive, err := integrations.NewOutbound(nil, s.WrappingKey, nil)
	if err != nil {
		return systemError("secret")
	}
	from, to := archive, host
	if export {
		from, to = host, archive
	}
	for _, name := range []string{webhookSubscriptions, outgoingRules, outgoingVersions} {
		for _, row := range s.Tables[name] {
			sealed, err := hex.DecodeString(strings.TrimPrefix(row.text("sealed"), "\\x"))
			if err != nil {
				return systemError("secret")
			}
			if name == webhookSubscriptions {
				d := integrations.Destination{Sealed: sealed}
				d.ID, d.KeyID, d.Object, d.Origin = row.text("id"), row.text("key_id"), row.text("object_key"), row.text("origin")
				if json.Unmarshal(row["actions"], &d.Actions) != nil {
					return systemError("secret")
				}
				sealed, err = from.ResealSubscription(d, to)
			} else {
				var rule integrations.OutgoingRule
				var trigger storedOutgoingTrigger
				rule.ID, rule.Object = row.text("id"), row.text("object_key")
				if json.Unmarshal(row["revision"], &rule.Revision) != nil || json.Unmarshal(row["trigger"], &trigger) != nil {
					return systemError("secret")
				}
				rule.ActionKey = trigger.ActionKey
				actor := row.text("actor")
				if err = from.OpenRule(&rule, actor, sealed); err != nil {
					return systemError("secret")
				}
				sealed, err = to.SealRule(rule, actor)
			}
			if err != nil {
				return systemError("secret")
			}
			row["sealed"], _ = json.Marshal("\\x" + hex.EncodeToString(sealed))
		}
	}
	return nil
}

func (r *RecordRepository) verifySystemWebhooks(t *recordTx, c *metadata.Catalog, data systemTables) error {
	for _, row := range data[outgoingRules] {
		rule, _, err := r.loadOutgoing(t, row.text("id"), false)
		if err != nil || rule.Active && rule.Validate(c, r.workflowRequests) != nil {
			return systemError("secret")
		}
	}
	return nil
}
