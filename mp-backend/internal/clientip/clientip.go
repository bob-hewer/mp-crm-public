// Package clientip determines the network identity used for password login.
package clientip

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"time"
)

// Resolver trusts a single immediate reverse proxy. An empty setting uses
// the TCP peer. Only its configured name is looked up, never request data.
type Resolver struct {
	proxy   string
	address netip.Addr
	lookup  func(context.Context, string, string) ([]netip.Addr, error)
}

func New(trustedProxy string) *Resolver {
	ip, _ := netip.ParseAddr(trustedProxy)
	return &Resolver{proxy: trustedProxy, address: ip.Unmap(), lookup: net.DefaultResolver.LookupNetIP}
}

// Addr returns an unzoned, canonical address for both IPv4 and IPv6. A trusted
// edge must overwrite X-Forwarded-For with a single verified address. Missing
// attribution must never put the whole proxy under a shared client ban.
func (r *Resolver) Addr(q *http.Request) (netip.Addr, error) {
	remote, err := netip.ParseAddrPort(q.RemoteAddr)
	if err != nil || remote.Addr().Zone() != "" {
		return netip.Addr{}, errors.New("invalid login peer address")
	}
	peer := remote.Addr().Unmap()
	if r == nil || r.proxy == "" {
		return peer, nil
	}
	trusted, err := r.trusts(q.Context(), peer)
	if err != nil {
		return netip.Addr{}, err
	}
	if !trusted {
		return peer, nil
	}
	values := q.Header.Values("X-Forwarded-For")
	if len(values) == 1 {
		if ip, err := netip.ParseAddr(values[0]); err == nil && ip.Zone() == "" {
			return ip.Unmap(), nil
		}
	}
	return netip.Addr{}, errors.New("invalid client address from trusted proxy")
}

func (r *Resolver) trusts(ctx context.Context, peer netip.Addr) (bool, error) {
	if r.address.IsValid() {
		return peer == r.address, nil
	}
	// Compose can replace a proxy container while keeping the daemon alive.
	// Re-resolve the service name at admission so an obsolete peer isn't trusted.
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	addresses, err := r.lookup(ctx, "ip", r.proxy)
	if err != nil || len(addresses) == 0 {
		return false, errors.New("cannot resolve configured login proxy")
	}
	for _, ip := range addresses {
		if peer == ip.Unmap() {
			return true, nil
		}
	}
	return false, nil
}
