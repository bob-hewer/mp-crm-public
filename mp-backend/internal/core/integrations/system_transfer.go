package integrations

import "mpcrm/internal/core/records"

// ResealSubscription authenticates the original subscription and binds its
// private destination and signing secret to another protected store. Neither
// installation key nor unsealed values leave the integration boundary.
func (w *Outbound) ResealSubscription(d Destination, to *Outbound) ([]byte, error) {
	if w == nil || to == nil {
		return nil, records.ErrUnavailable
	}
	url, key, err := w.open(d)
	if err != nil {
		return nil, err
	}
	return to.cipher.Seal(nil, nil, append(key, url...), d.associatedData()), nil
}
